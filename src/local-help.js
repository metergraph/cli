export const LOCAL = {
  demo: ["Try the offline support desk and save an editable check",
    "metergraph demo [--out DIR] [--json]"],
  eval: ["Check a saved result against expected JSON fields",
    "metergraph eval run SUITE (--sample | --input RUN) --arm t1|floor_a1|floor_a2 [--json]"],
  replay: ["Compare local traces with ezswap 0.4.0",
    "metergraph replay estimate|map|run FILE --models LIST [options]",
    "metergraph replay report RUN [--map] [--html FILE] [--json]"],
  record: ["Record model calls through the ezswap loopback proxy",
    "metergraph record [--upstream URL] [--port N] [--out DIR]"],
};
