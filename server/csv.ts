import { Problem } from "./http";

export function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let state: "start" | "literal" | "quoted" | "closed" = "start";
  for (const char of text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n") + "\n") {
    if (state === "quoted") {
      if (char === '"') state = "closed";
      else cell += char;
      continue;
    }
    if (char === "," || char === "\n") {
      record.push(cell);
      cell = "";
      state = "start";
      if (char === "\n") {
        if (record.some(Boolean)) rows.push(record);
        record = [];
      }
    } else if (char === '"' && state === "start") {
      state = "quoted";
    } else if (char === '"' && state === "closed") {
      cell += char;
      state = "quoted";
    } else if (state === "closed" || char === '"') {
      throw new Problem(400, "Check quotation marks in the CSV.");
    } else {
      cell += char;
      state = "literal";
    }
  }
  if (state === "quoted") throw new Problem(400, "A quoted value in the CSV was not closed.");
  return rows;
}
