import { Building2, Plus } from "lucide-react";
import type { Metadata } from "next";
import { Suspense } from "react";
import { ArchiveContactButton, ContactForm, CreateSupplierForm } from "@/components/suppliers/forms";
import { Badge, Card, CardHeader, PageHeader } from "@/components/ui";
import { CreatePanel } from "@/components/workspace/create-panel";
import { DirectoryEmpty, DirectoryLoading, DirectorySurface } from "@/components/workspace/directory";
import type { Actor } from "@/server/actor";
import { requireActor } from "@/server/auth/session";
import { listSuppliers, type SupplierView } from "@/server/suppliers/service";

export const metadata: Metadata = { title: "Suppliers" };

export default async function SuppliersPage() {
  const actor = await requireActor();
  return (
    <DirectorySurface>
      <Suspense fallback={<DirectoryLoading title="Suppliers" label="Loading suppliers…" />}>
        <SupplierDirectory actor={actor} />
      </Suspense>
    </DirectorySurface>
  );
}

async function SupplierDirectory({ actor }: { actor: Actor }) {
  const suppliers = await listSuppliers(actor);
  const addSupplier = (
    <CreatePanel title="Add supplier" description="Add a company to this workspace’s supplier directory.">
      <CreateSupplierForm />
    </CreatePanel>
  );

  return (
    <>
      <PageHeader
        title="Suppliers"
        description="Manage suppliers and their contacts in this workspace. You send each RFQ yourself; Pier never emails suppliers."
        actions={suppliers.length ? addSupplier : undefined}
      />
      {suppliers.length === 0 ? (
        <DirectoryEmpty
          icon={Building2}
          title="No suppliers yet"
          description="Add a supplier you already buy from, then add the person who receives your RFQs."
          action={addSupplier}
        />
      ) : (
        <Card>
          <CardHeader title="Supplier directory" description={actor.orgName} />
          <ul className="divide-y divide-divider">
            {suppliers.map((supplier) => <SupplierRow key={supplier.id} supplier={supplier} />)}
          </ul>
        </Card>
      )}
    </>
  );
}

function SupplierRow({ supplier }: { supplier: SupplierView }) {
  const activeCount = supplier.contacts.filter((contact) => !contact.archived).length;
  const contactStatus = supplier.contacts.length === 0 ? "No contacts" : activeCount === 0
    ? "No active contacts"
    : `${activeCount} active ${activeCount === 1 ? "contact" : "contacts"}`;

  return (
    <li className="px-4 py-4">
      <div className="flex min-w-0 flex-wrap items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-rail text-link">
          <Building2 aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold">{supplier.name}</h3>
          {supplier.notes ? <p className="mt-0.5 max-w-prose text-row text-muted">{supplier.notes}</p> : null}
        </div>
        <Badge>{contactStatus}</Badge>
      </div>
      <section aria-label={`Contacts for ${supplier.name}`} className="mt-3 rounded-lg border border-divider bg-canvas sm:ml-12">
        <h4 className="rounded-t-lg border-b border-divider bg-rail px-3 py-2 text-xs font-semibold text-muted">Contacts</h4>
        {supplier.contacts.length === 0 ? (
          <p className="px-3 py-3 text-row text-muted">No contacts yet. Add a named recipient before drafting an RFQ.</p>
        ) : (
          <ul className="divide-y divide-divider">
            {supplier.contacts.map((contact) => (
              <li key={contact.id} className="px-3 py-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{contact.name}</span>
                      {contact.archived ? <Badge>Archived</Badge> : null}
                    </div>
                    <p className="mt-0.5 text-row text-muted">
                      {[contact.email, contact.roleTitle, contact.phone].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  <ArchiveContactButton contact={contact} />
                </div>
                {!contact.archived ? (
                  <details className="mt-1">
                    <summary className="w-fit cursor-pointer rounded-sm py-1 text-xs font-semibold text-link hover:underline">Edit <span className="sr-only">{contact.name}</span></summary>
                    <div className="mt-2"><ContactForm supplierId={supplier.id} contact={contact} /></div>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <details className="border-t border-divider px-3 py-2">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm py-1 text-xs font-semibold text-link hover:underline">
            <Plus aria-hidden="true" className="size-3.5" />
            Add a contact <span className="sr-only">to {supplier.name}</span>
          </summary>
          <div className="mt-3 pb-2"><ContactForm supplierId={supplier.id} /></div>
        </details>
      </section>
    </li>
  );
}
