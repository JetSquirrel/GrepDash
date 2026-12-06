# Proposal: task-based Data Tools for GrepDash

## Why change the entry point?

Someone with a file of JSON logs usually knows which table they want to query. Today they also need to know when to use Ingest, when to edit a Pipeline, and how to get back to Tables. Even after a successful pipeline dry run, the shortcut to Ingest opens the page without carrying over the selected pipeline.

Give users three starting points: **Import logs**, **Aggregate over time**, and **Browse tables**. Each opens a working example with editable steps. Keep the SQL and YAML editors available for users who want to inspect the generated definition or work directly with it.

## Start with one complete import

1. Choose **Import logs** and paste a few JSON records or open an NDJSON file.
2. Inspect the sample beside its mapped columns. Pick a timestamp field and adjust names or types. Show a failing record next to the field that needs attention.
3. Choose the target table and select **Preview**. Use the existing pipeline dry-run endpoint to show the resulting columns and rows. Previewing samples must leave the target table untouched.
4. Select **Write these records**. Carry the connection, database, target table and selected pipeline through to ingestion. On success, offer **Open target table** in the existing table browser.

A user should be able to complete this path without writing YAML, drawing connections or selecting the same pipeline twice.

## A canvas for editing the steps

Show the template as a connected sequence: **File or pasted records → Map fields → Target table**. Selecting a step opens its settings and sample input/output. A plus button between steps offers compatible modules. Users can drag to reorder compatible steps or use a move action with the keyboard. If a move would put a step before a field it needs, identify the missing field.

The first release only needs ordered steps. That maps naturally to GreptimeDB pipeline processing and gives the team a way to test whether a canvas improves imports before adding branches or a general workflow engine. The interaction borrows from [n8n’s node editor](https://docs.n8n.io/workflows/components/nodes/).

## Reusable modules and templates

| Task | Suggested modules | Result |
| --- | --- | --- |
| Import JSON logs | File or paste, field mapping, timestamp parsing, target table | Preview records, then write one batch |
| Aggregate a metric | Source table, time column, window, grouping keys, aggregation, result table | Preview a bounded query, then create a continuous GreptimeDB Flow |
| Browse a table | Table picker, column selection, filters, row limit | Inspect results and continue in SQL |

Use distinct actions for different effects. **Write these records** performs a one-time import. **Create continuous aggregation** creates a Flow that continues to process incoming data. Existing pipelines can be used as steps by name, including those authored directly in YAML.

## Share workflow drafts with MCP clients

Use one draft representation for the canvas and the proposed GrepDash MCP server. A draft records the task, ordered modules, settings and target connection reference. Credentials stay with the connection. Give drafts stable IDs and revision numbers so an assistant can reopen a user's edits and detect a stale revision before saving.

Expose table schemas and module definitions as MCP resources. Start with tools to create or update a draft, retrieve it, and preview it against a supplied sample. Return structured rows or field-level errors together with the draft ID so a user can inspect the same result in GrepDash. Keep preview and apply separate operations. See the [MCP server concepts](https://modelcontextprotocol.io/docs/learn/server-concepts).

For example, a user could ask an assistant to treat `ts` as the timestamp in a log sample. The assistant would prepare the import and preview its columns. Opening that draft in GrepDash would show the same sample, field mapping and target table. The user could change the mapping and run the preview again before writing.

## Delivery and acceptance

1. Ship the JSON import template, shared draft model, preview, write action and target-table handoff. Test that a malformed timestamp can be corrected in place and preview writes zero records.
2. Add module insertion and reordering, then MCP draft creation and preview. Test that the same draft and sample yield the same mapped rows from both interfaces and that stale edits are detected.
3. Add the time-window aggregation template. Verify that preview uses a bounded query and that only the explicit create action installs a continuous Flow.
