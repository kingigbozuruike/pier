import config from "../../playwright.config";

/** The origin the dev server runs on, for cookies that select a synthetic buyer. */
export const E2E_ORIGIN = String(config.use?.baseURL);
