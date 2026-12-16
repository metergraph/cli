# Support routing

Import five synthetic Langfuse generation rows and check the assigned team. The refund went to sales. Each cases.json row contains the request, reviewed team and recorded team. Edit one recorded answer to introduce another failure.

From the repository root with Node 22 or newer, run

```sh
node examples/run.mjs routing
```

The example uses a fresh temporary directory, retains the output for inspection and checks the expected failure exit code. No account or provider calls.
