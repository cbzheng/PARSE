import type {
  OutcomePlotEncoding,
  OutcomePlotValue,
  JsonValue,
} from "./types";

const MAX_TABLE_COLUMNS = 8;
const MAX_TABLE_ROWS = 12;
const MAX_CELL_CODE_POINTS = 120;
const MAX_PLOTS = 3;
const MAX_PLOT_ROWS = 120;
const MAX_LABEL_CODE_POINTS = 80;

export interface RepresentationCandidateInput {
  path: string;
  mediaType: string;
  text: string;
}

export type CapturedRepresentationCandidate =
  | {
      kind: "table";
      sourcePath: string;
      title: string;
      columns: string[];
      rows: string[][];
      totalRows: number;
      totalColumns: number;
      omittedRows: number;
      omittedColumns: number;
      sampleStrategy: "bounded_semantic_columns";
    }
  | {
      kind: "plot";
      sourcePath: string;
      sourceChartId?: string;
      title: string;
      chartType: "bar" | "line" | "scatter";
      rows: Array<Record<string, OutcomePlotValue>>;
      x: OutcomePlotEncoding;
      y: OutcomePlotEncoding;
      color?: OutcomePlotEncoding;
      totalRows: number;
      truncated: boolean;
    };

/**
 * Deep, pure extraction Module used at the recorder seam. It converts an exact
 * immutable text snapshot into bounded renderer candidates; callers neither
 * know nor care which supported document dialect supplied the entities.
 */
export function extractRepresentationCandidates(
  input: RepresentationCandidateInput,
): CapturedRepresentationCandidate[] {
  if (input.mediaType === "text/csv" || input.mediaType === "text/tab-separated-values") {
    const table = tableCandidate(
      input.path,
      input.text,
      input.mediaType === "text/tab-separated-values" ? "\t" : ",",
    );
    return table ? [table] : [];
  }
  if (input.mediaType !== "application/json") return [];
  return plotCandidates(input.path, input.text);
}

export function readRepresentationCandidates(
  value: JsonValue | undefined,
): CapturedRepresentationCandidate[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    const parsed = parseCandidate(candidate);
    return parsed ? [parsed] : [];
  });
}

/**
 * Remove only the inert XML declaration and the two standard external SVG
 * doctypes emitted by tools such as Matplotlib. The returned bytes are what
 * the renderer stores and serves; source evidence keeps its original hash.
 */
export function sanitizeSafeStandaloneSvg(source: string): string | undefined {
  if (source.length > 5 * 1024 * 1024) return undefined;
  let sanitized = source.trimStart().replace(
    /^<\?xml\s+[^?]*\?>\s*/i,
    "",
  );
  sanitized = sanitized.replace(
    /^<!DOCTYPE\s+svg(?:\s+PUBLIC\s+(?:"[^"]*"|'[^']*')\s+(?:"[^"]*"|'[^']*')|\s+SYSTEM\s+(?:"[^"]*"|'[^']*'))?\s*>\s*/i,
    "",
  );
  return isSafeStandaloneSvg(sanitized) ? sanitized : undefined;
}

/** Only already-safe standalone SVG is exposed; unsafe markup stays evidence-only. */
export function isSafeStandaloneSvg(source: string): boolean {
  if (!/<svg(?:\s|>)/i.test(source) || source.length > 5 * 1024 * 1024) return false;
  if ([
    /<!doctype/i,
    /<!entity/i,
    /<\s*(?:script|foreignObject|iframe|object|embed|audio|video)\b/i,
    /\son[a-z]+\s*=/i,
    /\b(?:href|xlink:href)\s*=\s*["']\s*(?!#|data:image\/(?:png|jpeg|webp);base64,)/i,
    /javascript\s*:/i,
    /@import/i,
  ].some((pattern) => pattern.test(source))) return false;
  return [...source.matchAll(/url\s*\(([^)]*)\)/gi)].every((match) => {
    const target = match[1].trim().replace(/^(["'])(.*)\1$/, "$2").trim();
    return target.startsWith("#");
  });
}

function tableCandidate(
  sourcePath: string,
  source: string,
  delimiter: "," | "\t",
): Extract<CapturedRepresentationCandidate, { kind: "table" }> | undefined {
  const records = parseDelimited(source, delimiter);
  if (records.length < 2) return undefined;
  const width = records[0].length;
  if (width < 2 || records.some((record) => record.length !== width)) return undefined;
  const body = records.slice(1);
  const selected = selectTableColumns(records[0], body);
  const columns = selected.map((index) => clip(records[0][index], MAX_CELL_CODE_POINTS));
  const rows = body.slice(0, MAX_TABLE_ROWS).map((record) =>
    selected.map((index) => clip(record[index], MAX_CELL_CODE_POINTS))
  );
  return {
    kind: "table",
    sourcePath,
    title: leafLabel(sourcePath),
    columns,
    rows,
    totalRows: body.length,
    totalColumns: width,
    omittedRows: Math.max(0, body.length - rows.length),
    omittedColumns: Math.max(0, width - columns.length),
    sampleStrategy: "bounded_semantic_columns",
  };
}

function selectTableColumns(headers: readonly string[], rows: readonly string[][]): number[] {
  if (headers.length <= MAX_TABLE_COLUMNS) return headers.map((_, index) => index);
  const numeric = headers.map((_, index) =>
    rows.slice(0, 50).filter((row) => row[index].trim() !== "").every((row) =>
      Number.isFinite(Number(row[index]))
    )
  );
  const selected = new Set<number>([0, headers.length - 1]);
  for (const index of headers.map((_, index) => index)) {
    if (selected.size >= 4) break;
    if (!numeric[index]) selected.add(index);
  }
  for (let index = headers.length - 1; index >= 0 && selected.size < MAX_TABLE_COLUMNS; index -= 1) {
    if (numeric[index]) selected.add(index);
  }
  for (let index = 0; index < headers.length && selected.size < MAX_TABLE_COLUMNS; index += 1) {
    selected.add(index);
  }
  return [...selected].sort((left, right) => left - right).slice(0, MAX_TABLE_COLUMNS);
}

function plotCandidates(
  sourcePath: string,
  source: string,
): Array<Extract<CapturedRepresentationCandidate, { kind: "plot" }>> {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return [];
  }
  const root = record(value);
  if (!root) return [];
  const portable = portablePlotCandidates(sourcePath, root);
  if (portable.length > 0) return portable.slice(0, MAX_PLOTS);
  const vega = vegaLitePlotCandidate(sourcePath, root);
  return vega ? [vega] : [];
}

function portablePlotCandidates(
  sourcePath: string,
  root: Record<string, unknown>,
): Array<Extract<CapturedRepresentationCandidate, { kind: "plot" }>> {
  const manifest = record(root.manifest) ?? root;
  const snapshot = record(root.snapshot);
  const datasets = record(snapshot?.datasets ?? root.datasets);
  if (!datasets || !Array.isArray(manifest.charts)) return [];
  return manifest.charts.flatMap((candidate) => {
    const chart = record(candidate);
    const chartType = plotType(chart?.type);
    const encodings = record(chart?.encodings);
    const x = plotEncoding(encodings?.x);
    const y = plotEncoding(encodings?.y);
    const color = plotEncoding(encodings?.color);
    const datasetId = typeof chart?.dataset === "string" ? chart.dataset : undefined;
    const dataset = datasetId ? datasets[datasetId] : undefined;
    if (!chart || !chartType || !x || !y || !Array.isArray(dataset)) return [];
    const rows = boundedPlotRows(dataset, [x.field, y.field, color?.field]);
    if (rows.length === 0) return [];
    const totalRows = dataset.length;
    return [{
      kind: "plot" as const,
      sourcePath,
      ...(typeof chart.id === "string" && chart.id.trim()
        ? { sourceChartId: clip(chart.id, MAX_LABEL_CODE_POINTS) }
        : {}),
      title: clip(
        typeof chart.title === "string" && chart.title.trim()
          ? chart.title
          : `${leafLabel(sourcePath)} chart`,
        MAX_LABEL_CODE_POINTS,
      ),
      chartType,
      rows,
      x,
      y,
      ...(color ? { color } : {}),
      totalRows,
      truncated: totalRows > rows.length,
    }];
  });
}

function vegaLitePlotCandidate(
  sourcePath: string,
  root: Record<string, unknown>,
): Extract<CapturedRepresentationCandidate, { kind: "plot" }> | undefined {
  if (Array.isArray(root.transform) && root.transform.length > 0) return undefined;
  const mark = typeof root.mark === "string" ? root.mark : record(root.mark)?.type;
  const chartType = plotType(mark);
  const encoding = record(root.encoding);
  const x = plotEncoding(encoding?.x);
  const y = plotEncoding(encoding?.y);
  const color = plotEncoding(encoding?.color);
  const data = record(root.data);
  if (!chartType || !x || !y || !Array.isArray(data?.values)) return undefined;
  const rows = boundedPlotRows(data.values, [x.field, y.field, color?.field]);
  if (rows.length === 0) return undefined;
  const titleValue = typeof root.title === "string"
    ? root.title
    : typeof record(root.title)?.text === "string"
      ? record(root.title)!.text as string
      : `${leafLabel(sourcePath)} chart`;
  return {
    kind: "plot",
    sourcePath,
    title: clip(titleValue, MAX_LABEL_CODE_POINTS),
    chartType,
    rows,
    x,
    y,
    ...(color ? { color } : {}),
    totalRows: data.values.length,
    truncated: data.values.length > rows.length,
  };
}

function boundedPlotRows(
  values: readonly unknown[],
  fields: readonly (string | undefined)[],
): Array<Record<string, OutcomePlotValue>> {
  const required = [...new Set(fields.filter((field): field is string => Boolean(field)))];
  return values.slice(0, MAX_PLOT_ROWS).flatMap((candidate) => {
    const source = record(candidate);
    if (!source) return [];
    const row: Record<string, OutcomePlotValue> = {};
    for (const field of required) {
      const value = source[field];
      if (typeof value === "number" && Number.isFinite(value)) row[field] = value;
      else if (typeof value === "string") row[field] = clip(value, MAX_CELL_CODE_POINTS);
      else if (value === null) row[field] = null;
      else return [];
    }
    return [row];
  });
}

function plotEncoding(value: unknown): OutcomePlotEncoding | undefined {
  const encoding = record(value);
  if (!encoding || typeof encoding.field !== "string" || !encoding.field.trim()) return undefined;
  const type = ["nominal", "ordinal", "quantitative", "temporal"].includes(String(encoding.type))
    ? encoding.type as OutcomePlotEncoding["type"]
    : undefined;
  if (!type || encoding.aggregate !== undefined || encoding.bin !== undefined) return undefined;
  return {
    field: clip(encoding.field, MAX_LABEL_CODE_POINTS),
    type,
    ...(typeof encoding.label === "string" && encoding.label.trim()
      ? { label: clip(encoding.label, MAX_LABEL_CODE_POINTS) }
      : typeof encoding.title === "string" && encoding.title.trim()
        ? { label: clip(encoding.title, MAX_LABEL_CODE_POINTS) }
        : {}),
  };
}

function plotType(value: unknown): "bar" | "line" | "scatter" | undefined {
  if (value === "bar" || value === "line") return value;
  if (value === "point" || value === "circle" || value === "scatter") return "scatter";
  return undefined;
}

function parseCandidate(value: unknown): CapturedRepresentationCandidate | undefined {
  const candidate = record(value);
  if (!candidate || typeof candidate.sourcePath !== "string" || typeof candidate.title !== "string") {
    return undefined;
  }
  if (candidate.kind === "table") {
    const columns = candidate.columns;
    if (
      !stringArray(columns, 2, MAX_TABLE_COLUMNS)
      || !Array.isArray(candidate.rows)
      || !candidate.rows.every((row) =>
        stringArray(row, columns.length, columns.length)
      )
      || !safeCount(candidate.totalRows)
      || !safeCount(candidate.totalColumns)
      || !safeCount(candidate.omittedRows)
      || !safeCount(candidate.omittedColumns)
      || candidate.sampleStrategy !== "bounded_semantic_columns"
    ) return undefined;
    return candidate as CapturedRepresentationCandidate;
  }
  if (candidate.kind !== "plot") return undefined;
  const chartType = plotType(candidate.chartType);
  const x = plotEncoding(candidate.x);
  const y = plotEncoding(candidate.y);
  const color = candidate.color === undefined ? undefined : plotEncoding(candidate.color);
  if (
    !chartType || !x || !y || (candidate.color !== undefined && !color)
    || !Array.isArray(candidate.rows)
    || candidate.rows.length < 1
    || candidate.rows.length > MAX_PLOT_ROWS
    || !safeCount(candidate.totalRows)
    || typeof candidate.truncated !== "boolean"
  ) return undefined;
  const rows = boundedPlotRows(candidate.rows, [x.field, y.field, color?.field]);
  if (rows.length !== candidate.rows.length) return undefined;
  return {
    kind: "plot",
    sourcePath: candidate.sourcePath,
    ...(typeof candidate.sourceChartId === "string"
      ? { sourceChartId: candidate.sourceChartId }
      : {}),
    title: candidate.title,
    chartType,
    rows,
    x,
    y,
    ...(color ? { color } : {}),
    totalRows: candidate.totalRows,
    truncated: candidate.truncated,
  };
}

function parseDelimited(source: string, delimiter: "," | "\t"): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quoted) {
      if (character === '"' && source[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') quoted = false;
      else field += character;
    } else if (character === '"' && field.length === 0) quoted = true;
    else if (character === delimiter) {
      record.push(field.trim());
      field = "";
    } else if (character === "\n") {
      record.push(field.trim());
      records.push(record);
      record = [];
      field = "";
    } else if (character !== "\r") field += character;
  }
  record.push(field.trim());
  if (record.length > 1 || record[0] !== "") records.push(record);
  return quoted ? [] : records;
}

function stringArray(
  value: unknown,
  minimum: number,
  maximum: number,
): value is string[] {
  return Array.isArray(value)
    && value.length >= minimum
    && value.length <= maximum
    && value.every((item) => typeof item === "string");
}

function safeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function leafLabel(path: string): string {
  return clip(path.replaceAll("\\", "/").split("/").at(-1) ?? path, MAX_LABEL_CODE_POINTS);
}

function clip(value: string, maximum: number): string {
  const points = [...value.trim()];
  return points.length <= maximum
    ? points.join("")
    : `${points.slice(0, maximum - 1).join("")}…`;
}
