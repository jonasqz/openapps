import { requireUser } from '@openapps/sdk/next';
import { ErrorState } from '@openapps/ui';
import { TextLink } from '@/components/LinkButton';
import { loadLinkTargets, loadPage } from '@/lib/load';
import { PageForm } from '../PageForm';

/** Neue Seite, optional als Unterseite (`?parent=<id>`). Speichert wie `pages.create`. */
export const dynamic = 'force-dynamic';

export default async function NewPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Zuerst die Signatur des Gateways, vor jeder Abfrage und ausserhalb des
  // try: ohne sie keine Daten, auch nicht fuer einen Container im selben Netz.
  await requireUser();
  const params = await searchParams;
  const rawParent = Array.isArray(params.parent) ? params.parent[0] : params.parent;

  let parent: { id: string; title: string } | null = null;
  if (rawParent !== undefined && rawParent !== '') {
    const loaded = await loadPage(rawParent);
    if (loaded.kind !== 'ok' || loaded.value.archivedAt !== null) {
      return (
        <div className="flex min-w-0 flex-col gap-4">
          <TextLink href="/">← All pages</TextLink>
          <ErrorState
            title={
              loaded.kind === 'failed'
                ? 'Parent page could not be loaded'
                : 'Parent page does not exist or is archived'
            }
            description="Create the page without a parent or choose a different one."
          />
        </div>
      );
    }
    parent = { id: loaded.value.id, title: loaded.value.title };
  }

  const linkTargets = await loadLinkTargets();
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-4">
      <PageForm mode="create" parent={parent} linkTargets={linkTargets} />
    </div>
  );
}
