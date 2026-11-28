// The sources this package knows, by name.

import { crm } from "./crm.mjs";
import { forms } from "./forms.mjs";
import { helpdesk } from "./helpdesk.mjs";
import { payments } from "./payments.mjs";

export const SOURCES = Object.freeze({ crm, helpdesk, payments, forms });

/** The source named `name`, or an error that lists the known ones. */
export function getSource(name) {
  if (!Object.hasOwn(SOURCES, name)) throw new Error(`unknown source "${name}" (known: ${Object.keys(SOURCES).join(", ")})`);
  return SOURCES[name];
}
