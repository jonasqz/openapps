import { requireUser } from '@openapps/sdk/next';
import { TextLink } from '@/components/links';
import { ProjectForm } from '@/components/ProjectForm';

export default async function NewProjectPage() {
  // Keine Daten, aber dieselbe Regel wie jede Seite: ohne Signatur nichts.
  await requireUser();
  return (
    <>
      <TextLink href="/projects" className="self-start text-sm">
        ← Projects
      </TextLink>
      <ProjectForm />
    </>
  );
}
