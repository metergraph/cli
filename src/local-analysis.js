import { LocalError, options } from "./local-dataset.js";
import { readText } from "./local-files.js";
import { summarize, show } from "./analysis-report.js";
import { parseAttempts } from "./analysis-input.js";
import { detect } from "./analysis-detect.js";
import { compareAnalysis } from "./analysis-compare.js";
import { exportFindings } from "./analysis-export.js";
import { recover } from "./analysis-recover.js";

function sample() {
  const attempts = [0, 0, 2].flatMap((quantity, i) => [
    { role: "assistant", tool_calls: [{ id: String(i), function: { name: "reserve", arguments: { quantity } } }] },
    { role: "tool", tool_call_id: String(i), content: quantity > 0
      ? { ok: true } : { ok: false, error: { code: "invalid_arguments" } } }
  ]);
  return JSON.stringify({ task: "order-17", messages: attempts });
}

export async function analyze(args) {
  try {
    if (args[0] === "recover") return await recover(args.slice(1));
    if (args[0] === "export") return exportFindings(args[1], args.slice(2), sample);
    if (args[0] === "compare") {
      const flags = options(args.slice(2), ["--baseline", "--candidate"]);
      return compareAnalysis(args[1], flags["--baseline"], flags["--candidate"]);
    }
    if (args[0] === "show") return show(args[1], options(args.slice(2), ["--task"])["--task"]);
    const [file, ...flags] = args;
    if (!file || (file.startsWith("-") && file !== "--sample")) throw Error();
    const out = options(flags, ["--out"])["--out"];
    const text = file === "--sample" ? sample() : readText(file);
    const parsed = parseAttempts(text);
    detect(parsed.rows);
    return summarize(parsed, text, out);
  } catch (error) {
    return { outcome: "invalid_input", reason: "invalid_analysis",
      message: error instanceof LocalError ? error.message : "Check arguments, readable input and unused output path. Run metergraph analyze --help." };
  }
}
