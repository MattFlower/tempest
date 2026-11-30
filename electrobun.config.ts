import type { ElectrobunConfig } from "electrobun/main";

export default {
  app: {
    name: "Tempest",
    identifier: "com.tempest.app",
    version: "0.25.0",
  },
  runtime: {
    exitOnLastWindowClosed: true,
  },
  build: {
    bun: {
      entrypoint: "src/bun/index.ts",
    },
    views: {
      main: {
        entrypoint: "src/views/main/index.tsx",
      },
    },
    copy: {
      "node_modules/@xterm/xterm/css/xterm.css": "views/main/xterm.css",
      "src/views/main/styles/tailwind.css": "views/main/tailwind.css",
      // Copied rather than imported from index.tsx: Electrobun 2's view
      // bundler names every entry output index.js, so a CSS import collides.
      "src/views/main/styles/global.css": "views/main/index.css",
      "src/views/main/index.html": "views/main/index.html",
      "src/bun/hooks/tempest-hook.ts": "bun/tempest-hook.ts",
      "src/bun/hooks/tempest-channel.ts": "bun/tempest-channel.ts",
      "src/bun/hooks/pi-tempest-extension.ts": "bun/pi-tempest-extension.ts",
      "src/cli/dist/tempest-cli.js": "bun/tempest-cli.js",
      "src/bun/native/dist/libtempest-macos-attention.dylib": "bun/libtempest-macos-attention.dylib",
      // tempest-ptyd, the detached process that hosts terminals. It must stay
      // a single self-contained file: an app update replaces the bundle on
      // disk while an older daemon is still running from it.
      "src/daemon/dist/tempest-ptyd.js": "bun/tempest-ptyd.js",
      // Launcher the Homebrew cask links onto PATH (`binary` stanza in
      // .github/workflows/release.yml). Keep the two paths in sync.
      "src/cli/tempest-launcher.sh": "bun/tempest",
      "node_modules/monaco-editor/min/vs": "views/main/monaco-editor/min/vs",
      "src/vendor/monaco-vim.bundle.js": "views/main/monaco-vim.bundle.js",
    },
    mac: {
      icons: "icon.iconset",
      codesign: true,
      notarize: false,
      entitlements: {
        "com.apple.security.device.microphone":
          "Tempest needs microphone access for Claude Code voice input.",
      },
    },
  },
} satisfies ElectrobunConfig;
