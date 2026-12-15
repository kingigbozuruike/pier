"use client";

import "./globals.css";

export default function GlobalError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <title>Page unavailable · Pier</title>
        <main className="grid min-h-screen place-items-center px-6 py-8">
          <section aria-labelledby="outage-heading" className="card w-full max-w-md overflow-hidden">
            <div className="bg-pier-900 px-6 py-3 text-lg font-semibold tracking-tight text-white">Pier</div>
            <div className="p-6 sm:p-8">
              <h1 id="outage-heading" className="text-2xl font-semibold tracking-tight text-ink">
                We couldn’t load this page
              </h1>
              <p className="mt-2 text-sm text-slate-600">Nothing was changed. You can try loading this page again.</p>
              <button type="button" className="btn btn-primary mt-6" onClick={retry}>
                Try again
              </button>
            </div>
          </section>
        </main>
      </body>
    </html>
  );
}
