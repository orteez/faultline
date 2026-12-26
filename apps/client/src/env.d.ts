/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BUILD_CHANNEL?: string;
  readonly VITE_BUILD_REF?: string;
  readonly VITE_APP_VERSION?: string;
  readonly VITE_PLAYTEST_FORM_URL?: string;
  readonly VITE_API_URL?: string;
  readonly VITE_RELAY_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
