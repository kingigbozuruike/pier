import { notFound } from "next/navigation";
import { AppearanceSelect } from "@/components/theme/appearance-select";
import { isThemePreviewEnabled } from "@/components/theme/preview";
import { ThemeProvider } from "@/components/theme/provider";
import { Badge, Callout, Card, CardHeader, EmptyState, Field, PageHeader } from "@/components/ui";

export default function DesignSystemPreview() {
  if (!isThemePreviewEnabled()) notFound();

  return (
    <ThemeProvider>
      <PageHeader
        eyebrow="PIER DESIGN SYSTEM / LOCAL PREVIEW"
        title="Appearance and components"
        description="A reference for Pier’s shared controls and procurement states. Examples are synthetic and don’t change workspace data."
      />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="space-y-4">
          <Card>
            <CardHeader title="Package scope" description="Line items and review states" />
            <div className="overflow-x-auto">
              <table className="table-base">
                <caption className="sr-only">Example package scope</caption>
                <thead>
                  <tr>
                    <th scope="col">Reference</th>
                    <th scope="col">Material</th>
                    <th scope="col" className="num">Qty</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td className="font-mono">L-001</td>
                    <td>Door hardware set</td>
                    <td className="num">24</td>
                    <td><Badge tone="success">Reviewed</Badge></td>
                  </tr>
                  <tr>
                    <td className="font-mono">L-002</td>
                    <td>Closer, surface mounted</td>
                    <td className="num">12</td>
                    <td><Badge tone="warning">Needs review</Badge></td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap gap-2 p-4">
              <Badge>Draft</Badge>
              <Badge tone="info">Evidence added</Badge>
              <Badge tone="danger">Blocked</Badge>
            </div>
          </Card>
          <Card>
            <CardHeader title="Supplier evidence" />
            <EmptyState title="No evidence attached">
              Saved supplier replies and quote documents appear here when a buyer adds them.
            </EmptyState>
          </Card>
        </div>
        <div className="space-y-4">
          <Card>
            <CardHeader title="Controls" description="Fields, focus and action variants" />
            <div className="space-y-4 p-4">
              <AppearanceSelect />
              <Field label="Package title" name="preview-title" hint="Use a name your project team recognizes.">
                <input id="preview-title" className="input" placeholder="e.g. Door hardware" aria-describedby="preview-title-hint" />
              </Field>
              <Field label="Scope revision" name="preview-revision" error="Enter a revision before continuing.">
                <input id="preview-revision" className="input input-invalid" aria-invalid="true" aria-describedby="preview-revision-error" />
              </Field>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn btn-primary">Save draft</button>
                <button type="button" className="btn btn-secondary">Edit scope</button>
                <button type="button" className="btn btn-ghost">Cancel</button>
                <button type="button" className="btn btn-destructive">Remove line</button>
                <button type="button" disabled className="btn btn-primary">Saving…</button>
              </div>
            </div>
          </Card>
          <Callout tone="info" title="Evidence stays with this package">
            Review source documents alongside the current revision.
          </Callout>
          <Callout tone="danger" title="Scope revision required" role="alert">
            Add the missing revision before this example can be marked ready.
          </Callout>
        </div>
      </div>
    </ThemeProvider>
  );
}
