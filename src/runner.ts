/**
 * voiden-rest-api — headless block parser.
 *
 * Parses REST request blocks from a parsed .void document (array of Block
 * objects) and returns a RestApiRequestState ready for executeRequestPipeline.
 *
 * No RunnerContext, no React — pure Node.js-compatible parsing logic.
 *
 * Default export: RunnerFactory — called by voiden-runner's plugin loader.
 * Named export:   buildRequest  — available for direct use / testing.
 */

import type { RunnerFactory, RunnerContext, Block, CliRequestState } from '@voiden/sdk/runner'
import { buildContentType, buildBodyParams, extractBinary, type RestDoc } from './lib/requestBuilder.js'

// requestBuilder.ts's BodyParam isn't exported — derive it from buildBodyParams's
// own return type instead of duplicating the shape or widening requestBuilder.ts's
// exports just for this.
type BodyParam = Awaited<ReturnType<typeof buildBodyParams>>[number]

// CliRequestState (from @voiden/sdk, not editable here) doesn't declare
// bodyParams/binary, but @voiden/executors' secureRequest.ts already reads
// them loosely off the request state — same shape the app's onBuildRequest
// handler already populates. Additive only; every existing field is untouched.
type RestApiRequestState = CliRequestState & {
  bodyParams?: BodyParam[]
  binary?: string | string[]
}

type Row = { key: string; value: string; enabled: boolean; omitIfUnresolved: boolean }

/** A cell's plain-text value, navigating the same tableCell -> paragraph ->
 *  text shape @voiden/executors' voidParser.ts now always inflates a
 *  compact-saved table into (see its own inflateTableNode doc comment) —
 *  matches requestBuilder.ts's buildBodyParams text-cell reading exactly,
 *  since headers-table and multipart-table are both just tables. */
function cellText(cell: any): string {
  return String(cell?.content?.[0]?.content?.[0]?.text ?? '').trim()
}

/** A method/url node's plain-text value — either a plain string, or the
 *  nested text-node form plugin.ts's onBuildRequest reads
 *  (`.content?.[0]?.text`), so a file that builds in the app also builds
 *  headless. */
function nodeText(node: any): string {
  if (typeof node.content === 'string') return node.content
  return String(node.content?.[0]?.text ?? '')
}

function extractRows(block: any): Row[] {
  const rows: Row[] = []
  if (!Array.isArray(block.content)) return rows
  for (const child of block.content) {
    if (child.type !== 'table') continue

    // Expanded tableRow/tableCell form — what parseVoidFile always produces
    // now. The compact `{ rows: [...] }` shorthand below is a defensive
    // fallback only, for anything that might still hand this function
    // un-inflated blocks directly (bypassing parseVoidFile) — parsed .void
    // files never reach this branch anymore.
    if (Array.isArray(child.content)) {
      for (const tableRow of child.content) {
        if (tableRow.type !== 'tableRow') continue
        const disabled = tableRow.attrs?.disabled === true
        const omitIfUnresolved = tableRow.attrs?.omitIfUnresolved === true
        const cells = Array.isArray(tableRow.content) ? tableRow.content : []
        const key = cellText(cells[0])
        const value = cellText(cells[1])
        if (key) rows.push({ key, value, enabled: !disabled, omitIfUnresolved })
      }
      continue
    }

    if (Array.isArray(child.rows)) {
      for (const r of child.rows) {
        const disabled = r.attrs?.disabled === true
        const omitIfUnresolved = r.attrs?.omitIfUnresolved === true
        if (Array.isArray(r.row) && r.row.length >= 2) {
          const key   = String(r.row[0] ?? '').trim()
          const value = String(r.row[1] ?? '').trim()
          if (key) rows.push({ key, value, enabled: !disabled, omitIfUnresolved })
        }
      }
    }
  }
  return rows
}

/**
 * Every row of every block of `type`, the way the app's getTable reads them:
 * a section can hold more than one table of a type (for example an imported
 * linkedBlock headers-table next to a local one). When an enabled key appears
 * more than once, local rows win over imported ones (attrs.importedFrom).
 */
function collectTable(blocks: Block[], type: string): Row[] {
  const tagged: Array<Row & { imported: boolean }> = []
  for (const block of blocks as any[]) {
    if (block?.type !== type) continue
    const imported = Boolean(block.attrs?.importedFrom)
    for (const row of extractRows(block)) tagged.push({ ...row, imported })
  }
  const localKeys = new Set(tagged.filter(r => r.enabled && !r.imported).map(r => r.key))
  return tagged
    .filter(r => !(r.enabled && r.imported && localKeys.has(r.key)))
    .map(({ imported: _imported, ...row }) => row)
}

/** The options-table as request metadata, matching the app's sendRequestHybrid. */
function optionsMetadata(blocks: Block[]): Record<string, unknown> {
  const options: Record<string, string> = {}
  for (const row of collectTable(blocks, 'options-table')) {
    if (row.enabled) options[row.key] = row.value
  }
  const metadata: Record<string, unknown> = {}
  if (options.follow_redirects?.trim().toLowerCase() === 'false') metadata.follow_redirects = false
  if (options.client_certificate?.trim()) metadata.client_certificate = options.client_certificate.trim()
  const tls = options.disable_tls_verification?.trim().toLowerCase()
  if (tls === 'true' || tls === 'false') metadata.disable_tls_verification = tls === 'true'
  return metadata
}

/**
 * Try to parse a REST request from an array of blocks.
 * Returns null when the blocks do not contain a REST request
 * (e.g. GraphQL or socket blocks are present instead).
 */
export async function buildRequest(blocks: Block[]): Promise<RestApiRequestState | null> {
  // Defer to specialised parsers
  if (blocks.some((b: any) => b.type === 'gqlquery'))       return null
  if (blocks.some((b: any) => b.type === 'socket-request')) return null

  const requestBlock = blocks.find((b: any) => b.type === 'request')
  if (!requestBlock) return null

  let method = 'GET'
  let url = ''
  if (Array.isArray(requestBlock.content)) {
    for (const node of requestBlock.content) {
      if (node.type === 'method') method = nodeText(node).trim().toUpperCase() || 'GET'
      if (node.type === 'url') url = nodeText(node).trim()
    }
  }
  if (!url) return null

  const headers     = collectTable(blocks, 'headers-table')
  const queryParams = collectTable(blocks, 'query-table')
  const pathParams  = collectTable(blocks, 'path-table')
  const cookies     = collectTable(blocks, 'cookies-table').filter(c => c.enabled)

  let body: string | undefined
  let contentType: string | undefined

  const jsonBody = blocks.find((b: any) => b.type === 'json_body')
  if (jsonBody?.attrs?.body) {
    body = String(jsonBody.attrs.body)
    const ct = jsonBody.attrs.contentType
    contentType = ct === 'html' ? 'text/html' : ct === 'text' ? 'text/plain' : 'application/json'
  }

  const xmlBody = blocks.find((b: any) => b.type === 'xml_body')
  if (xmlBody?.attrs?.body) {
    body = String(xmlBody.attrs.body)
    const xmlTypes = ['application/xml', 'text/xml', 'application/xhtml+xml']
    contentType = xmlTypes.includes(xmlBody.attrs.contentType)
      ? xmlBody.attrs.contentType
      : 'application/xml'
  }

  const ymlBody = blocks.find((b: any) => b.type === 'yml_body')
  if (ymlBody?.attrs?.body) {
    body = String(ymlBody.attrs.body)
    const yamlTypes = ['application/x-yaml', 'application/yaml', 'text/yaml', 'text/x-yaml']
    contentType = yamlTypes.includes(ymlBody.attrs.contentType)
      ? ymlBody.attrs.contentType
      : 'application/x-yaml'
  }

  // multipart-table / restFile (binary body) / fileLink attachments — reused
  // directly from requestBuilder.ts (the app's own block-parsing logic for
  // these node types), not reimplemented, so headless stays in lockstep with
  // whatever the app already does here.
  let bodyParams: BodyParam[] | undefined
  let binary: string | string[] | undefined
  if (!body) {
    const restDoc = { content: blocks } as unknown as RestDoc
    const getTableFn = (type: string) => (type === 'headers-table' ? headers : [])
    const multipartOrFormContentType = buildContentType(restDoc, getTableFn, undefined)

    if (multipartOrFormContentType === 'multipart/form-data' || multipartOrFormContentType === 'application/x-www-form-urlencoded') {
      const params = await buildBodyParams(restDoc, multipartOrFormContentType)
      if (params.length > 0) {
        bodyParams = params
        contentType = multipartOrFormContentType
      }
    }

    const binaryFiles = extractBinary(restDoc)
    if (binaryFiles) {
      binary = binaryFiles as string | string[]
      if (multipartOrFormContentType && multipartOrFormContentType !== 'none') contentType = multipartOrFormContentType
    }
  }

  return {
    method,
    url,
    headers,
    queryParams,
    pathParams,
    ...(cookies.length > 0 ? { cookies } : {}),
    body,
    contentType,
    bodyParams,
    binary,
    metadata: optionsMetadata(blocks),
  } as RestApiRequestState
}

// ─── RunnerFactory ────────────────────────────────────────────────────────────
// voiden-runner loads this default export and calls onload() with a headless
// context.  The plugin registers its buildRequest function so the runner can
// convert REST blocks into a request state without hardcoded imports.
// REST is the catch-all parser — it returns null for GraphQL and socket blocks
// so more specific parsers can be registered alongside it.

const createRestApiRunner: RunnerFactory = (context: RunnerContext) => {
  return {
    onload() {
      // ── Request container registration ────────────────────────────────────
      // Tells voiden-runner's MCP tools (list_requests/write_result) how to
      // find "the request" block and its URL/method for this protocol.
      // Cast to any: registerRequestContainer is a host capability not yet in
      // the published @voiden/sdk RunnerContext type.
      ;(context as any).registerRequestContainer?.({
        type: 'request',
        urlType: 'url',
        methodType: 'method',
      })

      // ── Request builder ───────────────────────────────────────────────────
      // Registers with the shared RequestOrchestrator. If this plugin is disabled
      // its handler is never registered → REST requests fail gracefully.
      //
      // onBuildRequest handlers run in plugin-load order (registry order — not
      // guaranteed REST-then-auth or auth-then-REST), each receiving the previous
      // handler's output as `request`. voiden-advanced-auth registers its own
      // handler that turns the `auth` block into extra header/query rows, so we
      // append our headers-table/query-table rows onto whatever's already in
      // `request` (rather than replacing it) — that way neither plugin's
      // contribution gets discarded no matter which one runs first.
      context.onBuildRequest(async (request, blocks) => {
        const built = await buildRequest(blocks)
        if (!built) return request
        const priorHeaders = Array.isArray((request as any)?.headers) ? (request as any).headers : []
        const priorQueryParams = Array.isArray((request as any)?.queryParams) ? (request as any).queryParams : []
        return {
          ...built,
          headers: [...priorHeaders, ...built.headers],
          queryParams: [...priorQueryParams, ...built.queryParams],
        }
      })
    },
  }
}

export default createRestApiRunner
