import { requireUser } from '@openapps/sdk/next';
import { AddDocumentForm } from '@/components/AddDocumentForm';

/** Formular „Add document“. Die Mutation ist das Tool `documents.add`. */
export default async function NewDocumentPage() {
  // Zuerst die Signatur des Gateways, vor jeder Abfrage und ausserhalb des
  // try: ohne sie keine Daten, auch nicht fuer einen Container im selben Netz.
  await requireUser();
  return (
    <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-6">
      <AddDocumentForm />
    </div>
  );
}
