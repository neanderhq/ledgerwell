import type { PoolClient } from "pg";
import { db, transaction } from "./db";
import { Problem, field, uuid } from "./http";
import { audit, requireOpen, type Member } from "./ledger";

export async function bankRules(member: Member) {
  const { rows } = await db().query(
    `select id,account_code,name,statement_text,journal_text,date_window,enabled,version
     from bank_rules where workspace_id=$1 order by name,id`, [member.workspace_id]);
  return rows;
}

export async function saveBankRule(member: Member, body: Record<string, unknown>) {
  if (member.role !== "controller") throw new Problem(403, "Only a controller can manage bank rules.");
  const id = uuid(body.id);
  const account = field(body.account, "bank or card account", 20);
  const name = field(body.name, "rule name", 80);
  const statement = field(body.statement, "statement description", 300);
  const journal = field(body.journal, "journal memo", 180);
  if (typeof body.enabled !== "boolean") throw new Problem(400, "Choose whether the rule is enabled.");
  const window = body.dateWindow;
  if (typeof window !== "number" || !Number.isInteger(window) || window < 0 || window > 7) {
    throw new Problem(400, "Choose a whole date window from 0 to 7 days.");
  }
  const version = body.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 || version >= 2147483647) {
    throw new Problem(400, "Reload the saved rule before changing it.");
  }
  return transaction(async client => {
    await requireOpen(client, member);
    const workspace = member.workspace_id;
    const { rows: [settings] } = await client.query(
      `select lower(regexp_replace(btrim($1),'[[:space:]]+',' ','g')) as statement,
              lower(regexp_replace(btrim($2),'[[:space:]]+',' ','g')) as journal`, [statement, journal]);
    const values = [workspace, id, account, name, settings.statement, settings.journal, window, body.enabled];
    if (!(await client.query("select 1 from accounts where workspace_id=$1 and code=$2 and bank_account", [workspace, account])).rowCount) {
      throw new Problem(404, "Choose a bank or card account in this workspace.");
    }
    const { rows: [prior] } = await client.query("select * from bank_rules where workspace_id=$1 and id=$2", [workspace, id]);
    if (prior && prior.account_code === account && prior.name === name && prior.statement_text === settings.statement &&
        prior.journal_text === settings.journal && prior.date_window === window && prior.enabled === body.enabled) {
      return { id, version: prior.version };
    }
    if ((prior?.version ?? 0) !== version) throw new Problem(409, "This rule changed. Reload it before saving.");
    const duplicate = await client.query(
      "select 1 from bank_rules where workspace_id=$1 and id<>$2 and account_code=$3 and statement_text=$4",
      [workspace, id, account, settings.statement]);
    if (duplicate.rowCount) throw new Problem(409, "A rule already covers that description on this account.");
    if (!prior && (await client.query("select 1 from bank_rules where workspace_id=$1 limit 1 offset 49", [workspace])).rowCount) {
      throw new Problem(409, "This workspace can save up to 50 bank rules. Edit an existing rule.");
    }
    const { rows: [saved] } = await client.query(
      `insert into bank_rules(workspace_id,id,account_code,name,statement_text,journal_text,date_window,enabled)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (workspace_id,id) do update set account_code=$3,name=$4,statement_text=$5,
       journal_text=$6,date_window=$7,enabled=$8,version=bank_rules.version+1 returning id,version`, values);
    await audit(client, member, prior ? "bank_rule.updated" : "bank_rule.created", id);
    return saved;
  });
}

export async function bankRulePreview(member: Member, value: unknown, client?: PoolClient) {
  const id = uuid(value);
  // Limit the preview before candidate lookup. Rows outside it remain available for manual review.
  const { rows: [result] } = await (client ?? db()).query(
    `with statement as (
        select workspace_id,id,ends_on,match_revision from bank_statements
        where workspace_id=$1 and id=$2 and reconciled_at is null
      ), eligible as (
        select s.workspace_id,s.ends_on,sl.reference,sl.bank_date,sl.description,sl.amount_cents,
               sl.account_code,r.name as rule,r.journal_text,r.date_window
        from statement s
        join statement_lines sl on sl.workspace_id=s.workspace_id and sl.statement_id=s.id and sl.journal_id is null
        left join journals category on category.workspace_id=sl.workspace_id and category.id=sl.categorization_journal_id
          and category.rejected_at is null
        join bank_rules r on r.workspace_id=s.workspace_id and r.account_code=sl.account_code and r.enabled
          and r.statement_text=lower(regexp_replace(btrim(sl.description),'[[:space:]]+',' ','g'))
        where category.id is null
        order by sl.bank_date,sl.reference limit 101
      ), possible as (
        select e.reference,e.bank_date::text,e.description,e.amount_cents::text,e.rule,
          j.journal_id,j.line_no,j.memo,j.book_date::text,
          not exists (select 1 from eligible other where other.reference<>e.reference
            and other.account_code=e.account_code and other.amount_cents=e.amount_cents and other.journal_text=e.journal_text
            and abs(j.book_date-other.bank_date)<=other.date_window) as exclusive
        from eligible e
        left join lateral (
          select l.journal_id,l.line_no,j.memo,j.book_date
          from journal_lines l join journals j on j.workspace_id=l.workspace_id and j.id=l.journal_id
          where l.workspace_id=e.workspace_id and l.account_code=e.account_code and l.amount_cents=e.amount_cents
            and j.posted_at is not null and j.book_date<=e.ends_on
            and abs(j.book_date-e.bank_date)<=e.date_window
            and lower(regexp_replace(btrim(j.memo),'[[:space:]]+',' ','g'))=e.journal_text
            and not exists (select 1 from statement_lines used where used.workspace_id=l.workspace_id
              and (used.categorization_journal_id=l.journal_id or (used.journal_id=l.journal_id and used.journal_line_no=l.line_no)))
            and not exists (select 1 from statement_payout_sources used where used.workspace_id=l.workspace_id
              and used.journal_id=l.journal_id and used.line_no=l.line_no)
          order by l.journal_id,l.line_no limit 2
        ) j on true
      ), choices as (
        select p.*,count(journal_id) over(partition by reference) as candidates
        from possible p
      )
      select s.match_revision as "matchRevision",
        (select count(*)>100 from eligible) as truncated,
        coalesce((select json_agg(json_build_object('reference',c.reference,'description',c.description,'amount',c.amount_cents,
            'rule',c.rule,'journal',c.journal_id,'line',c.line_no,'memo',c.memo,'bankDate',c.bank_date,'journalDate',c.book_date) order by c.reference)
          from choices c where c.journal_id is not null and c.candidates=1 and c.exclusive), '[]'::json) as suggestions,
        coalesce((select json_agg(json_build_object('reference',e.reference,'description',e.description,'amount',e.amount_cents,
            'bankDate',e.bank_date,'rule',e.rule,'reason',case when exists(select 1 from choices c where c.reference=e.reference and c.journal_id is not null)
              then 'More than one possible match' else 'No eligible posted match' end) order by e.reference)
          from eligible e where not exists(select 1 from choices c where c.reference=e.reference and c.journal_id is not null
            and c.candidates=1 and c.exclusive)), '[]'::json) as exceptions
      from statement s`, [member.workspace_id, id]);
  if (!result) throw new Problem(404, "Open statement unavailable.");
  // An omitted row could also use one of these journals. Refuse suggestions until the preview is complete.
  return result.truncated ? { ...result, suggestions: [] } : result;
}
