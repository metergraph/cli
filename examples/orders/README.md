# Order extraction

The customer ordered five. Score a saved candidate against two baseline runs. The test expects exit 21 when the candidate returns six. Edit quantity.json in the printed directory to explore a different requirement.

From the repository root with Node 22 or newer, run

```sh
node examples/run.mjs orders
```

The example uses a fresh temporary directory, retains the output for inspection and checks the expected failure exit code. No account or provider calls.
