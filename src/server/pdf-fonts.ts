import { join, sep } from "node:path";

/**
 * Where pdf.js finds its standard fonts. The package is external to the bundle and installed under the
 * app's own `node_modules`; asking the module resolver for it does not survive a production build, which
 * replaces the lookup with a module number.
 */
export const pdfStandardFontsUrl = () => join(process.cwd(), "node_modules", "pdfjs-dist", "standard_fonts") + sep;
