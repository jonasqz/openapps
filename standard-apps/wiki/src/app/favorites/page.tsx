import { PageHeader } from '@openapps/ui';
import { PageTable } from '@/components/PageTable';
import { listFavorites, type PageSummary } from '@/lib/pages';
import { viewerId } from '@/lib/viewer';

/** Die eigenen Favoriten. Liest wie das Tool `favorites.list`. */
export const dynamic = 'force-dynamic';

export default async function FavoritesPage() {
  // Zuerst die Signatur des Gateways, vor jeder Abfrage und ausserhalb des
  // try: ohne sie keine Daten, auch nicht fuer einen Container im selben Netz.
  const viewer = await viewerId();
  let pages: PageSummary[] = [];
  let failed = false;
  try {
    pages = (await listFavorites(viewer)).pages;
  } catch (error) {
    console.error('[wiki] favorites:', error);
    failed = true;
  }

  return (
    <div className="flex min-w-0 flex-col">
      <PageHeader
        eyebrow="Wiki"
        title="Favorites"
        description="Pages you marked with “Add to favorites”. Only you see your list."
      />
      <PageTable
        caption="Favorite pages"
        pages={pages}
        failed={failed}
        empty={{
          title: 'No favorites yet',
          description: 'Open a page and choose “Add to favorites” to find it here quickly.',
        }}
      />
    </div>
  );
}
