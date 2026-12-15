import type { Metadata } from "next";
import { ArchiveContactButton, ContactForm, CreateSupplierForm } from "@/components/suppliers/forms";
import { Badge, Card, CardHeader, EmptyState, PageHeader } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { listSuppliers } from "@/server/suppliers/service";
import { saveContactAction, setContactArchivedAction } from "./actions";

export const metadata: Metadata = { title: "Suppliers" };

export default async function SuppliersPage() {
  const actor = await requireActor();
  const suppliers = await listSuppliers(actor);
  return (
    <>
      <PageHeader
        title="Suppliers"
        description={`Suppliers and contacts ${actor.orgName} already works with. Pier never emails them: you send each RFQ yourself.`}
      />
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          {suppliers.length === 0 ? (
            <Card>
              <EmptyState title="No suppliers yet">Add the suppliers you already buy from, with one contact each.</EmptyState>
            </Card>
          ) : (
            suppliers.map((s) => (
              <Card key={s.id}>
                <CardHeader title={s.name} description={s.notes ?? undefined} />
                {s.contacts.length === 0 ? (
                  <p className="px-5 pt-4 text-sm text-slate-600">No contacts yet. An RFQ needs a named person to go to.</p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {s.contacts.map((c) => (
                      <li key={c.id} className="px-5 py-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className={`text-sm ${c.archived ? "text-slate-400" : ""}`}>
                            <span className="font-medium text-ink">{c.name}</span>{" "}
                            {c.archived ? <Badge>Archived</Badge> : null}
                            <span className="block text-slate-600">
                              {c.email}
                              {c.roleTitle ? ` · ${c.roleTitle}` : ""}
                              {c.phone ? ` · ${c.phone}` : ""}
                            </span>
                          </div>
                          <ArchiveContactButton submitAction={setContactArchivedAction.bind(null, c.id, !c.archived)} contact={c} />
                        </div>
                        {!c.archived ? (
                          <details className="mt-2">
                            <summary className="cursor-pointer text-sm font-medium text-pier-700">Edit</summary>
                            <div className="mt-3">
                              <ContactForm submitAction={saveContactAction.bind(null, s.id, c.id)} supplierId={s.id} contact={c} />
                            </div>
                          </details>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
                <details className="border-t border-slate-100 px-5 py-3" open={s.contacts.length === 0}>
                  <summary className="cursor-pointer text-sm font-medium text-pier-700">Add a contact</summary>
                  <div className="mt-3">
                    <ContactForm submitAction={saveContactAction.bind(null, s.id, null)} supplierId={s.id} />
                  </div>
                </details>
              </Card>
            ))
          )}
        </div>
        <Card className="self-start">
          <CardHeader title="New supplier" />
          <CreateSupplierForm />
        </Card>
      </div>
    </>
  );
}
