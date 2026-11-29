import { z } from 'zod';
import { APP_NAME_PATTERN, TOOL_NAME_MAX_LENGTH, TOOL_NAME_PATTERN } from './names.js';

/**
 * Das eine Rechtemodell (CLAUDE.md Grundsatz 4): Wer (Subjekt-Art) darf was
 * (Verb) auf welcher Ressource. Dieselben drei Achsen gelten für Mensch → App,
 * App → App und Agent → Tool. Durchgesetzt wird immer zentral (Gateway,
 * Postgres-Grant, Plattform-MCP) — eine App enthält nie Rechte-Code.
 *
 * Im Manifest stehen *gewünschte* Rechte. Sie sind ein Antrag, keine Freigabe:
 * Default-Deny bleibt, bis die Control Plane `grant` ausführt.
 */

/** Mensch, Gruppe, App oder Agent — die vier Subjekt-Arten. */
export const subjectKindSchema = z.enum(['human', 'group', 'app', 'agent']);
export type SubjectKind = z.infer<typeof subjectKindSchema>;

/** Lesen, schreiben, ausführen. */
export const verbSchema = z.enum(['read', 'write', 'execute']);
export type Verb = z.infer<typeof verbSchema>;

/** App, Tabelle, View oder Tool. */
export const resourceKindSchema = z.enum(['app', 'table', 'view', 'tool']);
export type ResourceKind = z.infer<typeof resourceKindSchema>;

/** Bezeichner: Kleinbuchstaben, Ziffern, Bindestrich. Fuer Kategorien, nicht fuer App-Namen. */
const slug = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'expected a slug of [a-z0-9-]');

/**
 * App-Name nach der einen Regel (`names.ts`), gleich der Control Plane: ein
 * Name, den das Manifest annimmt, muss sich auch anlegen, freigeben und
 * aufrufen lassen.
 */
export const appNameSchema = z
  .string()
  .regex(
    APP_NAME_PATTERN,
    'expected an app name of [a-z0-9-], 3 to 40 characters, starting with a letter and not ending with a hyphen',
  );

/** Tool-Name nach der einen Regel (`names.ts`), etwa `contacts.list`. */
export const toolNameSchema = z
  .string()
  .min(1)
  .max(TOOL_NAME_MAX_LENGTH)
  .regex(TOOL_NAME_PATTERN, 'expected [a-z0-9._-]');

/** Tabellen und Views: wie bisher Kleinbuchstaben, Ziffern, `_` und `.`. */
const OBJECT_NAME = /^[a-z0-9_.]+$/;

/**
 * Qualifizierter Ressourcen-Name. `app` ist der App-Slug, in dessen Namensraum
 * die Ressource liegt — bei Tabellen und Views ist das das Postgres-Schema, bei
 * Tools der Tool-Namensraum der App. `name` entfällt bei `kind: 'app'`, weil die
 * App selbst die Ressource ist.
 */
export const resourceRefSchema = z
  .object({
    kind: resourceKindSchema,
    app: appNameSchema,
    name: z.string().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    // Tools folgen der Tool-Regel (Bindestrich erlaubt), Tabellen und Views
    // der Objekt-Regel. Sonst liesse sich ein Tool wie `search-sync`
    // anbieten, aber nicht beantragen.
    if (value.name !== undefined && value.kind !== 'app') {
      const ok =
        value.kind === 'tool' ? TOOL_NAME_PATTERN.test(value.name) : OBJECT_NAME.test(value.name);
      if (!ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['name'],
          message: value.kind === 'tool' ? 'expected [a-z0-9._-]' : 'expected [a-z0-9_.]',
        });
      }
    }
    if (value.kind === 'app' && value.name !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['name'],
        message: "kind 'app' must not set 'name'",
      });
    }
    if (value.kind !== 'app' && value.name === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['name'],
        message: `kind '${value.kind}' requires 'name'`,
      });
    }
  });
export type ResourceRef = z.infer<typeof resourceRefSchema>;

/**
 * Ein gewünschtes Recht. `subjectId` bleibt offen, wenn die App ein Recht für
 * eine erst bei der Installation bekannte Gruppe beantragt — die Control Plane
 * fragt es dann beim Freigeben ab.
 */
export const requestedGrantSchema = z
  .object({
    subjectKind: subjectKindSchema,
    subjectId: z.string().min(1).max(128).optional(),
    verb: verbSchema,
    resource: resourceRefSchema,
    /** Warum die App das braucht. Geht ins Review-Gate und in die Freigabe-UI. */
    reason: z.string().min(1).max(500),
  })
  .strict();
export type RequestedGrant = z.infer<typeof requestedGrantSchema>;

export { slug as slugSchema };
