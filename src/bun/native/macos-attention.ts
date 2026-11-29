import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { dlopen, FFIType, JSCallback, ptr } from "bun:ffi";

export interface NotificationClickTarget {
  workspacePath: string;
  terminalId: string;
}

export interface NativeNotificationRequest {
  identifier: string;
  title: string;
  subtitle?: string;
  body?: string;
  workspacePath?: string;
  terminalId?: string;
  /** Play macOS default notification sound inside UNUserNotificationCenter (false when using custom sound or silent). */
  playDefaultSound?: boolean;
}

export type NotificationPermissionStatus =
  | "authorized"
  | "denied"
  | "not_determined"
  | "provisional"
  | "unavailable";

export interface NativeAttentionBridge {
  readonly notificationsSupported: boolean;
  readonly dockBadgeSupported: boolean;
  readonly soundSupported: boolean;
  postNotification(req: NativeNotificationRequest): boolean;
  removeNotification(identifier: string): void;
  setDockBadge(label: string): void;
  playSound(soundName: string): boolean;
  getPermissionStatus(): NotificationPermissionStatus;
  refreshPermissionStatus(): void;
  isAppActive(): boolean;
  dispose(): void;
}

export function resolveNativeAttentionDylibPath(
  baseDir: string = import.meta.dir,
): string | null {
  const candidates = [
    // Packaged Electrobun build: index.js and copied dylib both live in Resources/app/bun/
    join(baseDir, "libtempest-macos-attention.dylib"),
    // Running from src/bun/native/ after `bun run build:native`
    join(baseDir, "dist", "libtempest-macos-attention.dylib"),
    // Running from src/bun/ after `bun run build:native`
    resolve(baseDir, "native/dist/libtempest-macos-attention.dylib"),
    // Running from repo root
    resolve(process.cwd(), "src/bun/native/dist/libtempest-macos-attention.dylib"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function toCString(value: string): Buffer {
  return Buffer.from(`${value}\0`, "utf8");
}

/**
 * Load the optional macOS Objective-C attention helper dylib via bun:ffi.
 * Falls back gracefully to a no-op bridge (letting the caller use Electrobun's
 * Utils.showNotification + afplay) if unavailable.
 */
export function createMacOSAttentionBridge(
  onNotificationClick: (target: NotificationClickTarget) => void,
  fallbackNotify?: (req: NativeNotificationRequest) => void,
): NativeAttentionBridge {
  if (process.platform !== "darwin") {
    return createFallbackBridge(fallbackNotify);
  }

  const dylibPath = resolveNativeAttentionDylibPath();
  if (!dylibPath) {
    console.warn(
      "[attention] Native macOS helper dylib not found; falling back to Utils.showNotification (no click routing or Dock badge).",
    );
    return createFallbackBridge(fallbackNotify);
  }

  try {
    const lib = dlopen(dylibPath, {
      tempest_attention_init: {
        args: [FFIType.function],
        returns: FFIType.bool,
      },
      tempest_attention_shutdown: {
        args: [],
        returns: FFIType.void,
      },
      tempest_attention_post_notification: {
        args: [
          FFIType.cstring,
          FFIType.cstring,
          FFIType.cstring,
          FFIType.cstring,
          FFIType.cstring,
          FFIType.cstring,
          FFIType.bool,
        ],
        returns: FFIType.bool,
      },
      tempest_attention_remove_notification: {
        args: [FFIType.cstring],
        returns: FFIType.void,
      },
      tempest_attention_pop_click: {
        args: [FFIType.ptr, FFIType.i32],
        returns: FFIType.i32,
      },
      tempest_attention_set_dock_badge: {
        args: [FFIType.cstring],
        returns: FFIType.void,
      },
      tempest_attention_play_sound: {
        args: [FFIType.cstring],
        returns: FFIType.bool,
      },
      tempest_attention_get_permission_status: {
        args: [],
        returns: FFIType.i32,
      },
      tempest_attention_refresh_permission: {
        args: [],
        returns: FFIType.void,
      },
      tempest_attention_is_app_active: {
        args: [],
        returns: FFIType.bool,
      },
    });

    const popBuf = new Uint8Array(8192);
    const popBufPtr = ptr(popBuf);
    const decoder = new TextDecoder();

    const drainClicks = () => {
      for (let i = 0; i < 32; i++) {
        const len = lib.symbols.tempest_attention_pop_click(
          popBufPtr,
          popBuf.byteLength,
        );
        if (len <= 0) break;
        try {
          const text = decoder.decode(popBuf.subarray(0, len));
          const parsed = JSON.parse(text) as Partial<NotificationClickTarget>;
          if (parsed.workspacePath && parsed.terminalId) {
            onNotificationClick({
              workspacePath: parsed.workspacePath,
              terminalId: parsed.terminalId,
            });
          }
        } catch (err) {
          console.warn("[attention] Failed to parse notification click payload:", err);
        }
      }
    };

    const clickSignal = new JSCallback(drainClicks, {
      args: [],
      returns: FFIType.void,
      threadsafe: true,
    });

    const notificationsReady = Boolean(
      lib.symbols.tempest_attention_init(clickSignal),
    );
    if (!notificationsReady) {
      console.warn(
        "[attention] UNUserNotificationCenter unavailable (no app bundle identifier); falling back to Utils.showNotification.",
      );
    }

    return {
      notificationsSupported: notificationsReady,
      dockBadgeSupported: true,
      soundSupported: true,
      postNotification(req) {
        if (notificationsReady) {
          const ok = lib.symbols.tempest_attention_post_notification(
            toCString(req.identifier),
            toCString(req.title),
            toCString(req.subtitle ?? ""),
            toCString(req.body ?? ""),
            toCString(req.workspacePath ?? ""),
            toCString(req.terminalId ?? ""),
            Boolean(req.playDefaultSound),
          );
          if (ok) return true;
        }
        fallbackNotify?.(req);
        return false;
      },
      removeNotification(identifier) {
        if (!notificationsReady || !identifier) return;
        lib.symbols.tempest_attention_remove_notification(toCString(identifier));
      },
      setDockBadge(label) {
        lib.symbols.tempest_attention_set_dock_badge(toCString(label));
      },
      playSound(soundName) {
        return Boolean(lib.symbols.tempest_attention_play_sound(toCString(soundName)));
      },
      getPermissionStatus() {
        const code = lib.symbols.tempest_attention_get_permission_status();
        switch (code) {
          case 1:
            return "not_determined";
          case 2:
            return "denied";
          case 3:
            return "authorized";
          case 4:
            return "provisional";
          default:
            return "unavailable";
        }
      },
      refreshPermissionStatus() {
        lib.symbols.tempest_attention_refresh_permission();
      },
      isAppActive() {
        return Boolean(lib.symbols.tempest_attention_is_app_active());
      },
      dispose() {
        // Synchronously clear gClickSignal under gStateLock, uninstall ObjC
        // delegates, and clear the Dock badge. Deliberately keep both the
        // Objective-C dylib and the threadsafe JSCallback trampoline alive
        // until process exit so any concurrent click delivery on the main
        // thread cannot race into freed code.
        try {
          lib.symbols.tempest_attention_shutdown();
        } catch {
          // ignore
        }
      },
    };
  } catch (err) {
    console.warn("[attention] Failed to load native macOS helper dylib:", err);
    return createFallbackBridge(fallbackNotify);
  }
}

export function createFallbackBridge(
  fallbackNotify?: (req: NativeNotificationRequest) => void,
): NativeAttentionBridge {
  return {
    notificationsSupported: false,
    dockBadgeSupported: false,
    soundSupported: process.platform === "darwin",
    postNotification(req) {
      fallbackNotify?.(req);
      return false;
    },
    removeNotification() {},
    setDockBadge() {},
    playSound(soundName) {
      if (process.platform !== "darwin") return false;
      const safeName = soundName.replace(/[^A-Za-z0-9_-]/g, "") || "Glass";
      const path = `/System/Library/Sounds/${safeName}.aiff`;
      if (!existsSync(path)) return false;
      try {
        Bun.spawn(["afplay", path], { stdout: "ignore", stderr: "ignore" });
        return true;
      } catch {
        return false;
      }
    },
    getPermissionStatus() {
      return "unavailable";
    },
    refreshPermissionStatus() {},
    isAppActive() {
      return true;
    },
    dispose() {},
  };
}
