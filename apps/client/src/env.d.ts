/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BUILD_CHANNEL?: string;
  readonly VITE_BUILD_REF?: string;
  readonly VITE_PLAYTEST_FORM_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
