const SCHEMA = '"FO_CARE_APP"';

/**
 * Required-document rules per ticket category (ticket_category_attachment_slots)
 * and the shared checks used by every place a ticket can be created (the FO
 * app and the hotline form), so the rule is enforced once, on the server,
 * whatever the app screen allows.
 */

// Files are uploaded to the shared Drive folder by the Apps Script apps, so a
// genuine attachment link always starts with this.
const DRIVE_URL_PREFIX = 'https://drive.google.com/';

/** Slots for one category, in display order. `runner` is db or a transaction client. */
async function getSlotsForCategory(runner, categoryId) {
  const { rows } = await runner.query(
    `SELECT slot_key, label, is_required, sort_order
     FROM ${SCHEMA}.ticket_category_attachment_slots
     WHERE category_id = $1
     ORDER BY sort_order, id`,
    [categoryId]
  );
  return rows;
}

/**
 * Checks the files sent with a new ticket against the category's slots.
 *
 * Returns { ok: true, items } where items are the files to store
 * ({ url, file_name, attachment_type }), or { ok: false, error } with a
 * message written for the person filling in the form.
 *
 * Categories without slots are not restricted here (items is empty and the
 * caller keeps its older single-attachment behaviour).
 */
function checkAttachments({ slots, attachments, customFields, skipRequired }) {
  if (!slots.length) return { ok: true, items: [] };

  if (customFields && (customFields.is_bulk_request === true || customFields.is_bulk_request === 'true')) {
    return { ok: false, error: 'Bulk requests are not allowed for this ticket type. Please raise one ticket per farmer.' };
  }

  const byKey = new Map();
  (Array.isArray(attachments) ? attachments : []).forEach((a) => {
    if (!a || typeof a.url !== 'string' || !a.url.startsWith(DRIVE_URL_PREFIX)) return;
    const key = a.attachment_type;
    if (!slots.some((s) => s.slot_key === key)) return;
    if (!byKey.has(key)) {
      byKey.set(key, {
        url: a.url,
        file_name: a.file_name ? String(a.file_name).slice(0, 255) : null,
        attachment_type: key,
      });
    }
  });

  if (!skipRequired) {
    const missing = slots.filter((s) => s.is_required && !byKey.has(s.slot_key)).map((s) => s.label);
    if (missing.length) {
      return { ok: false, error: `Please attach the required document${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}.` };
    }
  }

  return { ok: true, items: Array.from(byKey.values()) };
}

/** Stores the files as one ticket_attachments row each. */
async function insertAttachments(client, ticketId, items, uploadedByRole) {
  for (const item of items) {
    await client.query(
      `INSERT INTO ${SCHEMA}.ticket_attachments (ticket_id, file_url, file_name, uploaded_by_role, attachment_type)
       VALUES ($1, $2, $3, $4, $5)`,
      [ticketId, item.url, item.file_name, uploadedByRole, item.attachment_type || null]
    );
  }
}

module.exports = { getSlotsForCategory, checkAttachments, insertAttachments, DRIVE_URL_PREFIX };