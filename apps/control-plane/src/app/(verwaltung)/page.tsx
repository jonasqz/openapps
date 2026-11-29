/**
 * Die Liste der Apps. Absichtlich duenn: jede Aktion existiert zuerst als Tool
 * im Plattform-MCP und als Endpunkt unter `/api`, die Seite zeigt nur.
 *
 * Leerer Zustand und Fehlerzustand kommen aus `Table` selbst (`empty`,
 * `error`) — das Design System verlangt beide und liefert sie mit, damit keine
 * Liste sie vergisst.
 */

import { Table, type TableColumn } from '@openapps/ui';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { listApps } from '../../domain';
import type { App } from '../../domain/types';
import { currentActorOrNull } from '../../lib/actor';
import { domainContext } from '../../lib/runtime';
import { publicErrorMessage } from '../../lib/http';
import { PageHeader } from './page-header';

export const dynamic = 'force-dynamic';

/**
 * Die Seite rendert auf dem Server, `Table` ist eine Client-Komponente: Eine
 * Spalte nennt deshalb ihr `field` und keine `cell`. Abgeleitete Werte stehen
 * vorher in der Zeile (`AppRow`), nicht in einer Funktion.
 */
interface AppRow {
  id: string;
  displayName: string;
  primaryDomain: string | null;
  schemaName: string;
  deployment: string;
}

const COLUMNS: readonly TableColumn<AppRow>[] = [
  { field: 'displayName', header: 'Name' },
  { field: 'primaryDomain', header: 'Domain' },
  { field: 'schemaName', header: 'Schema', hideBelow: 'md' },
  { field: 'deployment', header: 'Current deployment', hideBelow: 'sm' },
];

const toRow = (app: App): AppRow => ({
  id: app.id,
  displayName: app.displayName,
  primaryDomain: app.primaryDomain,
  schemaName: app.schemaName,
  deployment: app.currentDeploymentId ?? 'not deployed yet',
});

export default async function AppsPage() {
  const requestHeaders = await headers();
  const request = new Request('http://control-plane/apps', { headers: requestHeaders });

  // Ohne Session gibt es hier nichts zu zeigen, auch keinen Fehlerzustand:
  // der Nutzer gehoert auf den Login (Spec 1.3 laesst `/login` offen).
  const actor = await currentActorOrNull(request);
  if (actor === null) redirect('/login?next=%2F');

  let apps: readonly App[] = [];
  let failure: string | undefined;
  try {
    apps = await listApps(domainContext(), { actor });
  } catch (error) {
    failure = publicErrorMessage(error, 'page:apps');
  }

  return (
    <section>
      <PageHeader
        title="Apps"
        description="Each app has its own schema and its own role. You only see apps you have a read grant on."
      />
      <Table
        caption="Apps on this instance"
        columns={COLUMNS}
        rows={apps.map(toRow)}
        searchable
        {...(failure === undefined
          ? {}
          : { error: { title: 'Apps could not be loaded', description: failure } })}
        empty={{
          title: 'No apps yet',
          description: 'Apps are created with the MCP tool create_app, not here.',
        }}
      />
      <p className="mt-6 text-sm text-fg-muted">
        Creating, deploying and rolling back go through the platform MCP. Every action exists there
        first.
      </p>
    </section>
  );
}
