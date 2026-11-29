// Native macOS bridge for Tempest agent attention:
//   - Clickable notifications via UNUserNotificationCenter with automatic
//     fallback to NSUserNotificationCenter (for unsigned dev bundles whose
//     Info.plist isn't bound to a code signature) — both wired with click
//     delegates carrying { workspacePath, terminalId } userInfo
//   - Per-identifier generation counters so async post continuations cannot
//     race ahead of remove_notification and display stale banners
//   - NSApplication dockTile.badgeLabel
//   - macOS system sounds via NSSound
//
// Compiled into a small shared library (libtempest-macos-attention.dylib) and
// loaded via bun:ffi. All AppKit / UserNotifications calls dispatch onto the
// main queue, and click events travel back to Bun via a zero-arg threadsafe
// signal + NSLock-protected JSON queue (zero pointer lifetimes across threads).

#import <Cocoa/Cocoa.h>
#import <UserNotifications/UserNotifications.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef void (*TempestClickSignalFn)(void);

static NSLock *gStateLock = nil;
static NSMutableArray<NSString *> *gClickQueue = nil;
static NSMutableDictionary<NSString *, NSNumber *> *gNotificationGen = nil;
static uint64_t gNextNotificationGen = 0;
static TempestClickSignalFn gClickSignal = NULL;
static bool gShuttingDown = false;
static volatile bool gAppActive = true;
static id gActiveObserver = nil;
static id gResignObserver = nil;

static void ensureStateInitialized(void) {
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    gStateLock = [[NSLock alloc] init];
    gClickQueue = [[NSMutableArray alloc] init];
    gNotificationGen = [[NSMutableDictionary alloc] init];
  });
}

static uint64_t bumpNotificationGeneration(NSString *identStr) {
  if (!identStr || identStr.length == 0) return 0;
  ensureStateInitialized();
  [gStateLock lock];
  uint64_t next = ++gNextNotificationGen;
  gNotificationGen[identStr] = @(next);
  [gStateLock unlock];
  return next;
}

static void clearNotificationGeneration(NSString *identStr) {
  if (!identStr || identStr.length == 0) return;
  ensureStateInitialized();
  [gStateLock lock];
  [gNotificationGen removeObjectForKey:identStr];
  [gStateLock unlock];
}

static void finishNotificationGeneration(NSString *identStr, uint64_t expectedGen) {
  if (!identStr || identStr.length == 0 || expectedGen == 0) return;
  ensureStateInitialized();
  [gStateLock lock];
  if ([gNotificationGen[identStr] unsignedLongLongValue] == expectedGen) {
    [gNotificationGen removeObjectForKey:identStr];
  }
  [gStateLock unlock];
}

static bool isNotificationGenerationCurrent(NSString *identStr, uint64_t expectedGen) {
  if (!identStr || identStr.length == 0 || expectedGen == 0) return false;
  ensureStateInitialized();
  [gStateLock lock];
  bool ok = !gShuttingDown &&
            [gNotificationGen[identStr] unsignedLongLongValue] == expectedGen;
  [gStateLock unlock];
  return ok;
}

static void enqueueClickPayload(NSString *workspacePath, NSString *terminalId) {
  ensureStateInitialized();
  NSMutableDictionary *dict = [NSMutableDictionary dictionary];
  if (workspacePath.length > 0) dict[@"workspacePath"] = workspacePath;
  if (terminalId.length > 0) dict[@"terminalId"] = terminalId;

  NSError *err = nil;
  NSData *jsonData = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
  if (!jsonData || err) return;

  NSString *jsonStr = [[NSString alloc] initWithData:jsonData encoding:NSUTF8StringEncoding];
  if (!jsonStr) return;

  [gStateLock lock];
  if (gShuttingDown) {
    [gStateLock unlock];
    return;
  }
  if (gClickQueue.count >= 64) {
    [gClickQueue removeObjectAtIndex:0];
  }
  [gClickQueue addObject:jsonStr];
  TempestClickSignalFn signalFn = gClickSignal;
  [gStateLock unlock];

  if (signalFn != NULL) {
    signalFn();
  }
}

static void bringAppForwardOnMainThread(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    @try {
      NSApplication *app = [NSApplication sharedApplication];
      if (!app) return;
      for (NSWindow *w in [app windows]) {
        if ([w isMiniaturized]) {
          [w deminiaturize:nil];
        }
      }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
      [app activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
    } @catch (NSException *e) {
      // Best effort
    }
  });
}

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"

@interface TempestNotificationDelegate
    : NSObject <UNUserNotificationCenterDelegate, NSUserNotificationCenterDelegate>
@end

@implementation TempestNotificationDelegate

// --- Modern UNUserNotificationCenterDelegate ---

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:
             (void (^)(UNNotificationPresentationOptions options))completionHandler {
  (void)center;
  (void)notification;
  UNNotificationPresentationOptions opts =
      UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList |
      UNNotificationPresentationOptionSound;
  completionHandler(opts);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
    didReceiveNotificationResponse:(UNNotificationResponse *)response
             withCompletionHandler:(void (^)(void))completionHandler {
  (void)center;
  @try {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
      NSDictionary *userInfo = response.notification.request.content.userInfo;
      NSString *workspacePath = [userInfo[@"workspacePath"] isKindOfClass:[NSString class]]
                                    ? userInfo[@"workspacePath"]
                                    : @"";
      NSString *terminalId = [userInfo[@"terminalId"] isKindOfClass:[NSString class]]
                                 ? userInfo[@"terminalId"]
                                 : @"";
      bringAppForwardOnMainThread();
      if (workspacePath.length > 0 && terminalId.length > 0) {
        enqueueClickPayload(workspacePath, terminalId);
      }
    }
  } @catch (NSException *e) {
    // Never prevent completionHandler from running
  }
  completionHandler();
}

// --- Legacy NSUserNotificationCenterDelegate (fallback for unsigned dev bundles) ---

- (BOOL)userNotificationCenter:(NSUserNotificationCenter *)center
     shouldPresentNotification:(NSUserNotification *)notification {
  (void)center;
  (void)notification;
  return YES;
}

- (void)userNotificationCenter:(NSUserNotificationCenter *)center
       didActivateNotification:(NSUserNotification *)notification {
  @try {
    NSDictionary *userInfo = notification.userInfo;
    NSString *workspacePath = [userInfo[@"workspacePath"] isKindOfClass:[NSString class]]
                                  ? userInfo[@"workspacePath"]
                                  : @"";
    NSString *terminalId = [userInfo[@"terminalId"] isKindOfClass:[NSString class]]
                               ? userInfo[@"terminalId"]
                               : @"";
    bringAppForwardOnMainThread();
    if (workspacePath.length > 0 && terminalId.length > 0) {
      enqueueClickPayload(workspacePath, terminalId);
    }
    [center removeDeliveredNotification:notification];
  } @catch (NSException *e) {
    // Best effort
  }
}

@end

static TempestNotificationDelegate *gDelegate = nil;
// 0 = unknown/unavailable, 1 = not_determined, 2 = denied, 3 = authorized, 4 = provisional
static volatile int gPermissionStatus = 0;

static bool hasAppBundleIdentifier(void) {
  NSString *bundleId = [[NSBundle mainBundle] bundleIdentifier];
  return bundleId != nil && bundleId.length > 0;
}

static void ensureDelegatesInstalledOnMainThread(void) {
  if (!gDelegate) {
    gDelegate = [[TempestNotificationDelegate alloc] init];
  }
  @try {
    NSUserNotificationCenter *legacy = [NSUserNotificationCenter defaultUserNotificationCenter];
    if (legacy && legacy.delegate != gDelegate) {
      legacy.delegate = gDelegate;
    }
  } @catch (NSException *e) {
    // Ignore
  }
  if (hasAppBundleIdentifier()) {
    @try {
      UNUserNotificationCenter *modern = [UNUserNotificationCenter currentNotificationCenter];
      if (modern && modern.delegate != gDelegate) {
        modern.delegate = gDelegate;
      }
    } @catch (NSException *e) {
      // Ignore
    }
  }
}

static void deliverLegacyNotificationOnMainThread(NSString *identStr,
                                                  uint64_t expectedGen,
                                                  NSString *titleStr,
                                                  NSString *subtitleStr,
                                                  NSString *bodyStr,
                                                  NSDictionary *userInfo,
                                                  bool playDefaultSound) {
  if (!isNotificationGenerationCurrent(identStr, expectedGen)) return;
  @try {
    ensureDelegatesInstalledOnMainThread();
    NSUserNotificationCenter *legacy = [NSUserNotificationCenter defaultUserNotificationCenter];
    if (!legacy) return;

    // Replace any existing delivered notification with the same identifier
    for (NSUserNotification *existing in [legacy deliveredNotifications]) {
      if (existing.identifier && [existing.identifier isEqualToString:identStr]) {
        [legacy removeDeliveredNotification:existing];
      }
    }

    NSUserNotification *notif = [[NSUserNotification alloc] init];
    notif.identifier = identStr;
    notif.title = titleStr;
    if (subtitleStr.length > 0) notif.subtitle = subtitleStr;
    if (bodyStr.length > 0) notif.informativeText = bodyStr;
    notif.userInfo = userInfo;
    notif.soundName = playDefaultSound ? NSUserNotificationDefaultSoundName : nil;
    [legacy deliverNotification:notif];
  } @catch (NSException *e) {
    fprintf(stderr, "[attention-native] legacy notification exception: %s\n",
            [[e reason] UTF8String]);
  }
  finishNotificationGeneration(identStr, expectedGen);
}

static void refreshPermissionStatusInternal(void) {
  if (!hasAppBundleIdentifier()) {
    gPermissionStatus = 0;
    return;
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    @try {
      UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
      [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        switch (settings.authorizationStatus) {
          case UNAuthorizationStatusNotDetermined:
            gPermissionStatus = 1;
            break;
          case UNAuthorizationStatusDenied:
            gPermissionStatus = 2;
            break;
          case UNAuthorizationStatusAuthorized:
            gPermissionStatus = 3;
            break;
          case UNAuthorizationStatusProvisional:
            gPermissionStatus = 4;
            break;
          default:
            gPermissionStatus = 0;
            break;
        }
      }];
    } @catch (NSException *e) {
      gPermissionStatus = 0;
    }
  });
}

void tempest_attention_refresh_permission(void) {
  refreshPermissionStatusInternal();
}

int tempest_attention_get_permission_status(void) {
  if (!hasAppBundleIdentifier()) return 0;
  return gPermissionStatus;
}

bool tempest_attention_is_app_active(void) {
  return gAppActive;
}

bool tempest_attention_init(TempestClickSignalFn onClickSignal) {
  ensureStateInitialized();
  [gStateLock lock];
  gShuttingDown = false;
  gClickSignal = onClickSignal;
  [gStateLock unlock];

  dispatch_async(dispatch_get_main_queue(), ^{
    @try {
      NSApplication *app = [NSApplication sharedApplication];
      if (app) {
        gAppActive = [app isActive];
      }
      NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
      if (!gActiveObserver) {
        gActiveObserver = [nc addObserverForName:NSApplicationDidBecomeActiveNotification
                                          object:nil
                                           queue:[NSOperationQueue mainQueue]
                                      usingBlock:^(__unused NSNotification *note) {
                                        gAppActive = true;
                                      }];
      }
      if (!gResignObserver) {
        gResignObserver = [nc addObserverForName:NSApplicationDidResignActiveNotification
                                          object:nil
                                           queue:[NSOperationQueue mainQueue]
                                      usingBlock:^(__unused NSNotification *note) {
                                        gAppActive = false;
                                      }];
      }
    } @catch (NSException *e) {
      // Ignore
    }
    ensureDelegatesInstalledOnMainThread();
    if (!hasAppBundleIdentifier()) {
      gPermissionStatus = 0;
      return;
    }
    @try {
      UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
      refreshPermissionStatusInternal();
      UNAuthorizationOptions opts =
          UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
      [center requestAuthorizationWithOptions:opts
                            completionHandler:^(BOOL granted, NSError *error) {
                              if (error) {
                                fprintf(stderr,
                                        "[attention-native] UNUserNotificationCenter auth error: %s (will use legacy fallback)\n",
                                        [[error localizedDescription] UTF8String]);
                              } else if (!granted) {
                                fprintf(stderr,
                                        "[attention-native] UNUserNotificationCenter not granted for %s\n",
                                        [[[NSBundle mainBundle] bundleIdentifier] UTF8String]);
                              }
                              refreshPermissionStatusInternal();
                            }];
    } @catch (NSException *e) {
      fprintf(stderr, "[attention-native] init exception: %s\n", [[e reason] UTF8String]);
    }
  });
  return true;
}

void tempest_attention_shutdown(void) {
  ensureStateInitialized();
  [gStateLock lock];
  gShuttingDown = true;
  gClickSignal = NULL;
  [gClickQueue removeAllObjects];
  [gNotificationGen removeAllObjects];
  [gStateLock unlock];

  dispatch_async(dispatch_get_main_queue(), ^{
    @try {
      NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
      if (gActiveObserver) {
        [nc removeObserver:gActiveObserver];
        gActiveObserver = nil;
      }
      if (gResignObserver) {
        [nc removeObserver:gResignObserver];
        gResignObserver = nil;
      }
    } @catch (NSException *e) {
      // Ignore
    }
    @try {
      NSApplication *app = [NSApplication sharedApplication];
      if (app) {
        [[app dockTile] setBadgeLabel:@""];
      }
    } @catch (NSException *e) {
      // Ignore
    }
    @try {
      NSUserNotificationCenter *legacy = [NSUserNotificationCenter defaultUserNotificationCenter];
      if (legacy && legacy.delegate == gDelegate) {
        legacy.delegate = nil;
      }
    } @catch (NSException *e) {
      // Ignore
    }
    if (hasAppBundleIdentifier()) {
      @try {
        UNUserNotificationCenter *modern = [UNUserNotificationCenter currentNotificationCenter];
        if (modern && modern.delegate == gDelegate) {
          modern.delegate = nil;
        }
      } @catch (NSException *e) {
        // Ignore
      }
    }
  });
}

bool tempest_attention_post_notification(const char *identifier,
                                         const char *title,
                                         const char *subtitle,
                                         const char *body,
                                         const char *workspacePath,
                                         const char *terminalId,
                                         bool playDefaultSound) {
  NSString *identStr =
      (identifier && identifier[0] != '\0')
          ? ([NSString stringWithUTF8String:identifier] ?: [[NSUUID UUID] UUIDString])
          : [[NSUUID UUID] UUIDString];
  NSString *titleStr =
      (title ? [NSString stringWithUTF8String:title] : nil) ?: @"Tempest";
  NSString *subtitleStr =
      (subtitle ? [NSString stringWithUTF8String:subtitle] : nil) ?: @"";
  NSString *bodyStr =
      (body ? [NSString stringWithUTF8String:body] : nil) ?: @"";
  NSString *wsStr =
      (workspacePath ? [NSString stringWithUTF8String:workspacePath] : nil) ?: @"";
  NSString *termStr =
      (terminalId ? [NSString stringWithUTF8String:terminalId] : nil) ?: @"";

  uint64_t expectedGen = bumpNotificationGeneration(identStr);
  if (expectedGen == 0) return false;

  NSMutableDictionary *userInfo = [NSMutableDictionary dictionary];
  if (wsStr.length > 0) userInfo[@"workspacePath"] = wsStr;
  if (termStr.length > 0) userInfo[@"terminalId"] = termStr;

  dispatch_async(dispatch_get_main_queue(), ^{
    if (!isNotificationGenerationCurrent(identStr, expectedGen)) return;
    ensureDelegatesInstalledOnMainThread();

    if (!hasAppBundleIdentifier()) {
      deliverLegacyNotificationOnMainThread(
          identStr, expectedGen, titleStr, subtitleStr, bodyStr, userInfo, playDefaultSound);
      return;
    }

    @try {
      UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
      void (^postModern)(void) = ^{
        if (!isNotificationGenerationCurrent(identStr, expectedGen)) return;
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = titleStr;
        if (subtitleStr.length > 0) content.subtitle = subtitleStr;
        if (bodyStr.length > 0) content.body = bodyStr;
        content.sound = playDefaultSound ? [UNNotificationSound defaultSound] : nil;
        content.userInfo = userInfo;

        UNNotificationRequest *request =
            [UNNotificationRequest requestWithIdentifier:identStr content:content trigger:nil];
        [center addNotificationRequest:request
                 withCompletionHandler:^(NSError *error) {
                   if (error) {
                     fprintf(stderr,
                             "[attention-native] addNotificationRequest error: %s — falling back to legacy API\n",
                             [[error localizedDescription] UTF8String]);
                     dispatch_async(dispatch_get_main_queue(), ^{
                       deliverLegacyNotificationOnMainThread(
                           identStr, expectedGen, titleStr, subtitleStr, bodyStr, userInfo, playDefaultSound);
                     });
                     return;
                   }
                   // If removed while addNotificationRequest was in flight, clean up immediately.
                   if (!isNotificationGenerationCurrent(identStr, expectedGen)) {
                     UNUserNotificationCenter *nc =
                         [UNUserNotificationCenter currentNotificationCenter];
                     [nc removePendingNotificationRequestsWithIdentifiers:@[ identStr ]];
                     [nc removeDeliveredNotificationsWithIdentifiers:@[ identStr ]];
                   } else {
                     finishNotificationGeneration(identStr, expectedGen);
                   }
                 }];
      };

      [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        if (!isNotificationGenerationCurrent(identStr, expectedGen)) return;
        if (settings.authorizationStatus == UNAuthorizationStatusAuthorized ||
            settings.authorizationStatus == UNAuthorizationStatusProvisional) {
          gPermissionStatus =
              (settings.authorizationStatus == UNAuthorizationStatusAuthorized) ? 3 : 4;
          dispatch_async(dispatch_get_main_queue(), postModern);
        } else if (settings.authorizationStatus == UNAuthorizationStatusNotDetermined) {
          gPermissionStatus = 1;
          UNAuthorizationOptions opts =
              UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
          [center requestAuthorizationWithOptions:opts
                                completionHandler:^(BOOL granted, NSError *error) {
                                  refreshPermissionStatusInternal();
                                  if (!isNotificationGenerationCurrent(identStr, expectedGen)) return;
                                  if (granted && !error) {
                                    dispatch_async(dispatch_get_main_queue(), postModern);
                                  } else {
                                    dispatch_async(dispatch_get_main_queue(), ^{
                                      deliverLegacyNotificationOnMainThread(
                                          identStr,
                                          expectedGen,
                                          titleStr,
                                          subtitleStr,
                                          bodyStr,
                                          userInfo,
                                          playDefaultSound);
                                    });
                                  }
                                }];
        } else {
          // User explicitly denied notifications in macOS System Settings — respect it.
          gPermissionStatus = 2;
          finishNotificationGeneration(identStr, expectedGen);
        }
      }];
    } @catch (NSException *e) {
      fprintf(stderr, "[attention-native] post notification exception: %s — trying legacy\n",
              [[e reason] UTF8String]);
      deliverLegacyNotificationOnMainThread(
          identStr, expectedGen, titleStr, subtitleStr, bodyStr, userInfo, playDefaultSound);
    }
  });
  return true;
}

void tempest_attention_remove_notification(const char *identifier) {
  if (!identifier || identifier[0] == '\0') return;
  NSString *identStr = [NSString stringWithUTF8String:identifier];
  if (!identStr || identStr.length == 0) return;
  // Invalidate any in-flight async post for this identifier immediately.
  clearNotificationGeneration(identStr);

  dispatch_async(dispatch_get_main_queue(), ^{
    if (hasAppBundleIdentifier()) {
      @try {
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        [center removePendingNotificationRequestsWithIdentifiers:@[ identStr ]];
        [center removeDeliveredNotificationsWithIdentifiers:@[ identStr ]];
      } @catch (NSException *e) {
        // Ignore
      }
    }
    @try {
      NSUserNotificationCenter *legacy = [NSUserNotificationCenter defaultUserNotificationCenter];
      for (NSUserNotification *n in [legacy deliveredNotifications]) {
        if (n.identifier && [n.identifier isEqualToString:identStr]) {
          [legacy removeDeliveredNotification:n];
        }
      }
    } @catch (NSException *e) {
      // Ignore
    }
  });
}

#pragma clang diagnostic pop

int tempest_attention_pop_click(char *outBuf, int outBufSize) {
  if (!outBuf || outBufSize <= 1) return 0;
  ensureStateInitialized();

  NSString *next = nil;
  [gStateLock lock];
  if (gClickQueue.count > 0) {
    next = gClickQueue[0];
    [gClickQueue removeObjectAtIndex:0];
  }
  [gStateLock unlock];

  if (!next) return 0;

  const char *utf8 = [next UTF8String];
  if (!utf8) return 0;
  size_t len = strlen(utf8);
  if ((int)len >= outBufSize) {
    len = (size_t)(outBufSize - 1);
  }
  memcpy(outBuf, utf8, len);
  outBuf[len] = '\0';
  return (int)len;
}

void tempest_attention_set_dock_badge(const char *label) {
  NSString *str = label ? [NSString stringWithUTF8String:label] : @"";
  dispatch_async(dispatch_get_main_queue(), ^{
    @try {
      NSApplication *app = [NSApplication sharedApplication];
      if (!app) return;
      [[app dockTile] setBadgeLabel:str];
    } @catch (NSException *e) {
      // Ignore
    }
  });
}

bool tempest_attention_play_sound(const char *soundName) {
  NSString *name = (soundName && soundName[0] != '\0')
                       ? [NSString stringWithUTF8String:soundName]
                       : @"Glass";
  dispatch_async(dispatch_get_main_queue(), ^{
    @try {
      NSSound *sound = [NSSound soundNamed:name];
      if (!sound) {
        NSString *sysPath =
            [NSString stringWithFormat:@"/System/Library/Sounds/%@.aiff", name];
        if ([[NSFileManager defaultManager] fileExistsAtPath:sysPath]) {
          sound = [[NSSound alloc] initWithContentsOfFile:sysPath byReference:YES];
        }
      }
      if (sound) {
        [sound stop];
        [sound play];
      }
    } @catch (NSException *e) {
      // Ignore
    }
  });
  return true;
}
