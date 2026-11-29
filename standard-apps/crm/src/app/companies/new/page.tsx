import { requireUser } from '@openapps/sdk/next';
import { CompanyForm } from '@/components/forms/CompanyForm';
import { TextLink } from '@/components/links';

export default async function NewCompanyPage() {
  // Zuerst die Signatur des Gateways, vor jeder Abfrage und ausserhalb des
  // try: ohne sie keine Daten, auch nicht fuer einen Container im selben Netz.
  await requireUser();
  return (
    <>
      <TextLink href="/companies" className="self-start text-sm">
        ← All companies
      </TextLink>
      <CompanyForm />
    </>
  );
}
