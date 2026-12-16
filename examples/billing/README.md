# Billing classifier

Use Python 3.11+ on macOS or Linux. This example trains a small CPU classifier and runs its exported predictor in isolated Python. Each cases.json row contains a message, a human label and a deliberately weak recorded prediction. This is a portability test. The tiny synthetic dataset cannot establish production accuracy.

From the repository root with Node 22 or newer, run

```sh
node examples/run.mjs billing
```

The example uses a fresh temporary directory, retains the output for inspection and checks the expected failure exit code. No account or provider calls.
