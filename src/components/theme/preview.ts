export function isThemePreviewEnabled() {
  return process.env.NODE_ENV === "development"
    && process.env.PIER_MODE === "local"
    && (process.env.PIER_THEME_PREVIEW === "1" || process.env.PIER_THEME_PREVIEW === "redesigned");
}

export function isRedesignedThemePreviewEnabled() {
  return isThemePreviewEnabled() && process.env.PIER_THEME_PREVIEW === "redesigned";
}
