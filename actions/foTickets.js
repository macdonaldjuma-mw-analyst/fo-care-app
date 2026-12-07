const db = require('../db');
const notifications = require('../notifications');
const attachmentRules = require('./attachments');

const SCHEMA = '"FO_CARE_APP"';

/**
 * Resolves who a ticket-raiser is when they are NOT a Core FO.
 *
 * Core FOs are still identified by GAS from the FSPM sheet, and their
 * tickets are written exactly as before (source_system 'core_program',
 * identity fields trusted from GAS). A non-core FO (e.g. MOP) is looked up
 * here in fo_users / fo_user_sites instead, and for them the server does
 * NOT trust the identity fields in the payload: name, program, ticket
 * source and the site's name all come from the database, and the site_id
 * the FO picked must be one of their own assigned sites.
 *
 * Core wins: an email that also sits in pod_structure is always treated
 * as Core, so it never lands in this path.
 *
 * Returns null when the email is not a (non-core) program FO.
 */
async function resolveProgramFo_(runner, email) {
  const clean = String(email || '').toLowerCase().trim();
  if (!clean) return null;

  const { rows } = await runner.query(
    `SELECT u.email, u.name, u.is_active, u.program_code,
            p.name AS program_name, p.source_system, p.features,
            p.excluded_category_codes
     FROM ${SCHEMA}.fo_users u
     JOIN ${SCHEMA}.programs p ON p.code = u.program_code
     WHERE u.email = $1
       AND p.is_core = false
       AND NOT EXISTS (
         SELECT 1 FROM ${SCHEMA}.pod_structure ps WHERE lower(btrim(ps.fo_email)) = $1
       )`,
    [clean]
  );
  return rows[0] || null;
}

/**
 * Ported from n8n's fo_care_tickets webhook, action "create_ticket".
 * Structurally mirrors hotline.js's createHotlineTicket: ticket insert +
 * optional attachment insert in one transaction.
 *
 * Core FOs: no RBAC gate here — fo_email / fo_name / site_id / site_name
 * are trusted as already re-derived server-side by GAS (from the FO's
 * authenticated Google session + the FSPM sheet) before this action is
 * invoked. Same trust boundary n8n had, just moved.
 *
 * Program FOs (MOP): checked against fo_users — see resolveProgramFo_
 * above. They must be active, must pick one of their own sites, and may
 * not use a category their program has hidden.
 *
 * custom_fields is stored as a real jsonb object ($9::jsonb) rather than
 * n8n's json-string-in-jsonb quirk (to_jsonb($9::text)). tickets.js's
 * getTicketDetail already unwraps the old quirk, so existing rows keep
 * working; new rows just never hit that branch.
 *
 * ticket_number is NOT set here — the live schema assigns it via a
 * BEFORE INSERT trigger (trg_tickets_assign_number).
 *
 * Resolver-notification email is a call to the dedicated notifications
 * webhook (notifications.js), so a slow or failed email can never block
 * or fail the FO's "ticket submitted" response.
 */
async function createFoTicket(payload) {
  const client = await db.pool.connect();
  let ticket;

  try {
    await client.query('BEGIN');

    // Defaults = Core behaviour, unchanged.
    let foEmail = payload.fo_email;
    let foName = payload.fo_name;
    let siteId = payload.site_id;
    let siteName = payload.site_name;
    let sourceSystem = 'core_program';

    const programFo = await resolveProgramFo_(client, payload.fo_email);
    if (programFo) {
      if (!programFo.is_active) {
        await client.query('ROLLBACK');
        return {
          success: false,
          error: 'Your access to FO Care is currently switched off. Please contact the support team.',
        };
      }

      const requestedSite = String(payload.site_id || '').trim();
      if (!requestedSite) {
        await client.query('ROLLBACK');
        return { success: false, error: 'Please choose the site this ticket is about.' };
      }

      const { rows: siteRows } = await client.query(
        `SELECT s.site_id, s.site_name
         FROM ${SCHEMA}.fo_user_sites us
         JOIN ${SCHEMA}.program_sites s ON s.site_id = us.site_id
         WHERE us.fo_email = $1 AND us.site_id = $2`,
        [programFo.email, requestedSite]
      );
      if (siteRows.length === 0) {
        await client.query('ROLLBACK');
        return { success: false, error: 'That site is not assigned to you. Please pick one of your own sites.' };
      }

      const { rows: catRows } = await client.query(
        `SELECT code FROM ${SCHEMA}.ticket_categories WHERE id = $1`,
        [payload.category_id]
      );
      if (catRows.length && (programFo.excluded_category_codes || []).includes(catRows[0].code)) {
        await client.query('ROLLBACK');
        return { success: false, error: 'This ticket type is not available for your program.' };
      }

      foEmail = programFo.email;
      foName = programFo.name;
      siteId = siteRows[0].site_id;
      siteName = siteRows[0].site_name;
      sourceSystem = programFo.source_system;
    }

    // Required documents (e.g. Debt Cancellation: deceased farmer's ID and
    // the chief's letter). Checked here, on the server, so a missing file
    // can't get through even if the app screen is bypassed.
    const slots = await attachmentRules.getSlotsForCategory(client, payload.category_id);
    const attachmentCheck = attachmentRules.checkAttachments({
      slots,
      attachments: payload.attachments,
      customFields: payload.custom_fields,
    });
    if (!attachmentCheck.ok) {
      await client.query('ROLLBACK');
      return { success: false, error: attachmentCheck.error };
    }

    const { rows } = await client.query(
      `INSERT INTO ${SCHEMA}.tickets (
        category_id, fo_email, fo_name, site_id, site_name,
        farmer_account, farmer_name, description, custom_fields, sla_due_at,
        source_system
      )
      SELECT
        $1, $2, $3, $4, $5,
        NULLIF(TRIM($6), ''), NULLIF(TRIM($7), ''), NULLIF(TRIM($8), ''),
        $9::jsonb,
        now() + (c.sla_hours || ' hours')::interval,
        $10
      FROM ${SCHEMA}.ticket_categories c WHERE c.id = $1
      RETURNING id, ticket_number, status_code, created_at`,
      [
        payload.category_id,
        foEmail,
        foName,
        siteId,
        siteName,
        payload.farmer_account || '',
        payload.farmer_name || '',
        payload.description || '',
        payload.custom_fields || {},
        sourceSystem,
      ]
    );

    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Failed to create ticket. Check that the category exists.' };
    }

    ticket = rows[0];

    if (attachmentCheck.items.length) {
      await attachmentRules.insertAttachments(client, ticket.id, attachmentCheck.items, 'fo');
    } else if (payload.attachment_url) {
      await client.query(
        `INSERT INTO ${SCHEMA}.ticket_attachments (ticket_id, file_url, file_name, uploaded_by_role)
         VALUES ($1, $2, $3, 'fo')`,
        [ticket.id, payload.attachment_url, payload.attachment_file_name || null]
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    // Only DB statements above this point can land here — the ticket is
    // NOT yet committed if we reach this catch, so a real ROLLBACK is
    // always the correct thing to do.
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // Deliberately OUTSIDE the transaction's try/catch/finally above: the
  // ticket is already safely committed by this point, so nothing that
  // happens here — a slow webhook, a thrown error, anything — can ever
  // roll back or fail a ticket that already exists. (notifyNewTicket
  // also swallows its own errors internally, so this is a second,
  // independent layer of protection against the exact same class of bug.)
  await notifications.notifyNewTicket(ticket.id);

  return {
    success: true,
    data: {
      id: Number(ticket.id),
      ticket_number: ticket.ticket_number,
      status_code: ticket.status_code,
      created_at: ticket.created_at,
    },
  };
}

/**
 * Ported from n8n's fo_care_tickets webhook, action "get_my_tickets".
 * Scope is fo_email + site_id together (not fo_email alone) — matches
 * n8n's Edit Fields -> Get_FO_Tickets exactly. Both values are trusted as
 * already re-derived server-side by the caller from the FO's authenticated
 * session, same as createFoTicket above.
 *
 * site_id is now optional: a program FO with several sites sees the
 * tickets for all of their sites together (each row carries its site_name
 * so the app can show which site it belongs to). Core always sends a
 * site_id, so Core behaviour is unchanged.
 */
async function getMyTickets(payload) {
  const { rows } = await db.query(
    `SELECT
      t.id, t.ticket_number, c.label AS category_label, t.status_code,
      s.label AS status_label, t.description, t.farmer_account, t.farmer_name,
      t.site_id, t.site_name,
      t.sla_due_at, t.created_at, t.updated_at,
      (t.sla_due_at IS NOT NULL AND now() > t.sla_due_at AND t.status_code IN ('OPEN', 'IN_PROGRESS', 'REOPENED')) AS is_overdue
    FROM ${SCHEMA}.tickets t
    JOIN ${SCHEMA}.ticket_categories c ON c.id = t.category_id
    JOIN ${SCHEMA}.ticket_statuses s ON s.code = t.status_code
    WHERE lower(t.fo_email) = lower($1)
      AND ($2::text IS NULL OR t.site_id = $2::text)
    ORDER BY t.created_at DESC`,
    [payload.fo_email, payload.site_id ? String(payload.site_id) : null]
  );

  return {
    success: true,
    data: rows.map((row) => ({
      id: row.id != null ? Number(row.id) : null,
      ticket_number: row.ticket_number ?? null,
      category_label: row.category_label ?? null,
      status_code: row.status_code ?? null,
      status_label: row.status_label ?? null,
      description: row.description ?? null,
      farmer_account: row.farmer_account ?? null,
      farmer_name: row.farmer_name ?? null,
      site_id: row.site_id ?? null,
      site_name: row.site_name ?? null,
      sla_due_at: row.sla_due_at ?? null,
      created_at: row.created_at ?? null,
      updated_at: row.updated_at ?? null,
      is_overdue: Boolean(row.is_overdue),
    })),
  };
}

/**
 * Ported from n8n's fo_care_tickets webhook, action "get_ticket_comments".
 * Ownership check is embedded in the JOIN (t.fo_email = $2), matching n8n
 * exactly — an FO requesting a ticket_id that isn't theirs just gets an
 * empty array back, never another FO's comments and never a distinct
 * "not yours" error. Same pattern as tickets.js's addComment.
 */
async function getTicketComments(payload) {
  const { rows } = await db.query(
    `SELECT tc.author_role, tc.author_name, tc.comment_text, tc.created_at
     FROM ${SCHEMA}.ticket_comments tc
     JOIN ${SCHEMA}.tickets t ON t.id = tc.ticket_id
     WHERE tc.ticket_id = $1 AND t.fo_email = $2
     ORDER BY tc.created_at ASC`,
    [payload.ticket_id, payload.fo_email]
  );

  return {
    success: true,
    data: rows.map((row) => ({
      author_role: row.author_role ?? null,
      author_name: row.author_name ?? null,
      comment_text: row.comment_text ?? null,
      created_at: row.created_at ?? null,
    })),
  };
}

/**
 * Ported from n8n's fo_care_tickets webhook, action "lookup_account".
 * Advisory only — GAS's lookupAccountNumber() already treats "not found"
 * as a soft failure that never blocks ticket submission, so this just
 * needs to return an honest empty/found result, same as n8n.
 *
 * FIXED during porting: n8n's version built this query by interpolating
 * account_number directly into the SQL text via an expression
 * (`={{ $json.body.payload.account_number }}`) rather than a parameterized
 * query — a real SQL-injection hole, since the value comes straight from
 * the FO app with no server-side validation. Parameterized here ($1),
 * consistent with every other query in this codebase.
 */
async function lookupAccount(payload) {
  const { rows } = await db.query(
    `SELECT account_number, client_name, district, site_name, site_id, fo_email, group_name
     FROM ${SCHEMA}.account_directory
     WHERE account_number::text = $1::text
     LIMIT 1`,
    [payload.account_number]
  );

  return { success: true, data: rows };
}

/**
 * Who is this email, if not a Core FO? Called by GAS only after the FSPM
 * sheet lookup finds no Core match, so Core users never reach this.
 *
 * Returns the FO's program, which app sections they may use, and their
 * assigned sites. "Not registered" is a normal answer (data: null), not an
 * error, so GAS can show its usual "not assigned to a site" message.
 */
async function getProgramProfile(payload) {
  const user = await resolveProgramFo_(db, payload.email);
  if (!user) {
    return { success: true, data: null };
  }

  if (!user.is_active) {
    return {
      success: false,
      error: 'Your access to FO Care is currently switched off. Please contact the support team.',
    };
  }

  const { rows: sites } = await db.query(
    `SELECT s.site_id, s.site_name, s.district
     FROM ${SCHEMA}.fo_user_sites us
     JOIN ${SCHEMA}.program_sites s ON s.site_id = us.site_id
     WHERE us.fo_email = $1
     ORDER BY s.district, s.site_name`,
    [user.email]
  );

  return {
    success: true,
    data: {
      email: user.email,
      name: user.name,
      program_code: user.program_code,
      program_name: user.program_name,
      features: user.features || {},
      sites,
    },
  };
}

/**
 * Site list for a program FO's District -> Site dropdowns, in the same
 * shape the Core pod-structure list uses so the app's existing dropdown
 * code works unchanged. It lists the program's own sites only; Core sites
 * are never mixed in.
 */
async function getProgramSites(payload) {
  const user = await resolveProgramFo_(db, payload.email);
  if (!user || !user.is_active) {
    return { success: true, data: [] };
  }

  const { rows } = await db.query(
    `SELECT s.site_id, s.district, s.site_name,
            COALESCE(string_agg(u.name, ', ' ORDER BY u.name), '') AS field_officer,
            COALESCE(string_agg(u.email, ', ' ORDER BY u.email), '') AS fo_email
     FROM ${SCHEMA}.program_sites s
     LEFT JOIN ${SCHEMA}.fo_user_sites us ON us.site_id = s.site_id
     LEFT JOIN ${SCHEMA}.fo_users u ON u.email = us.fo_email AND u.is_active = true
     WHERE s.program_code = $1
     GROUP BY s.site_id, s.district, s.site_name
     ORDER BY s.district, s.site_name`,
    [user.program_code]
  );
  return { success: true, data: rows };
}

/**
 * Ticket categories for a program FO: the same list and field definitions
 * Core sees, minus the categories their program hides (MOP: Order
 * Adjustment). Core keeps using its existing n8n path for this and is
 * unaffected.
 */
async function getProgramTicketCategories(payload) {
  const user = await resolveProgramFo_(db, payload.email);
  if (!user || !user.is_active) {
    return { success: true, data: [] };
  }

  const { rows } = await db.query(
    `SELECT
      c.id, c.code, c.label, c.sla_hours,
      COALESCE(
        json_agg(
          json_build_object(
            'field_key', f.field_key, 'label', f.label, 'field_type', f.field_type,
            'is_required', f.is_required, 'options', f.options, 'sort_order', f.sort_order,
            'depends_on_field_key', f.depends_on_field_key, 'depends_on_value', f.depends_on_value,
            'options_source', f.options_source, 'filter_by_field_key', f.filter_by_field_key,
            'is_locked', f.is_locked, 'is_account_number_field', f.is_account_number_field,
            'field_group', f.field_group
          ) ORDER BY f.sort_order
        ) FILTER (WHERE f.id IS NOT NULL), '[]'
      ) AS fields,
      COALESCE(
        (SELECT json_agg(json_build_object(
            'slot_key', s.slot_key, 'label', s.label, 'is_required', s.is_required, 'sort_order', s.sort_order
          ) ORDER BY s.sort_order, s.id)
         FROM ${SCHEMA}.ticket_category_attachment_slots s WHERE s.category_id = c.id),
        '[]'
      ) AS attachment_slots
    FROM ${SCHEMA}.ticket_categories c
    LEFT JOIN ${SCHEMA}.ticket_category_fields f ON f.category_id = c.id
    WHERE c.is_active = true
      AND NOT (c.code = ANY($1::text[]))
    GROUP BY c.id, c.code, c.label, c.sla_hours, c.sort_order
    ORDER BY c.sort_order`,
    [user.excluded_category_codes || []]
  );
  return { success: true, data: rows };
}

/**
 * Required-document rules for every category, as flat rows. Used by the FO
 * app to add the upload boxes to the category list for Core FOs, whose
 * category list still comes from n8n.
 */
async function getAttachmentSlots() {
  const { rows } = await db.query(
    `SELECT category_id, slot_key, label, is_required, sort_order
     FROM ${SCHEMA}.ticket_category_attachment_slots
     ORDER BY category_id, sort_order, id`
  );
  return { success: true, data: rows };
}

module.exports = {
  getAttachmentSlots,
  createFoTicket,
  getMyTickets,
  getTicketComments,
  lookupAccount,
  getProgramProfile,
  getProgramSites,
  getProgramTicketCategories,
};