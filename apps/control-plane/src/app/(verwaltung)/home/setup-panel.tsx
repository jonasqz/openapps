/**
 * Einrichtung auf Home (ADR 0026, 3): dieselbe Liste wie das MCP-Tool
 * `get_setup_status`, aus derselben Domaenenfunktion. Die Seite zeigt sie
 * nur Betreibern (`read` auf `app:*`) und nur, solange etwas offen ist.
 *
 * Nur Anzeige: Secrets werden hier weder angenommen noch gezeigt; jeder
 * Punkt sagt, welche Variable wo einzutragen ist (ADR 0026, 4).
 */

import {
  Badge,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  ErrorState,
  type BadgeTone,
} from '@openapps/ui';
import type { JSX } from 'react';
import type { SetupItem } from '../../../domain';

const STATE: Readonly<Record<SetupItem['state'], { label: string; tone: BadgeTone }>> = {
  done: { label: 'Done', tone: 'success' },
  missing: { label: 'Missing', tone: 'warning' },
  optional: { label: 'Optional', tone: 'neutral' },
};

export interface SetupPanelProps {
  readonly items: readonly SetupItem[] | null;
  readonly error?: string;
}

export function SetupPanel({ items, error }: SetupPanelProps): JSX.Element {
  return (
    <Card className="mb-6">
      <CardHeader
        title="Finish setting up the platform"
        description="Only operators see this, and only while something is missing. Values go into the env of the control plane, never into this page."
      />
      <CardBody>
        {error !== undefined ? (
          <ErrorState title="The setup status could not be loaded" description={error} />
        ) : items === null || items.length === 0 ? (
          <EmptyState
            title="Nothing to check"
            description="The platform reported no setup items. The MCP tool get_setup_status shows the same list."
          />
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {items.map((item) => (
              <li key={item.id} className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-fg">{item.title}</span>
                  <Badge tone={STATE[item.state].tone} srPrefix="Status: ">
                    {STATE[item.state].label}
                  </Badge>
                </div>
                <p className="text-sm text-fg-muted">{item.detail}</p>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}
