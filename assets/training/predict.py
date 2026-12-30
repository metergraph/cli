"""Standalone inference on JSON inputs, or merge a local response adapter for serving."""
import hashlib
import json
import math
import os
import re
import sys
from pathlib import Path

BASE = "HuggingFaceTB/SmolLM2-135M-Instruct"
REVISION = "12fd25f77366fa6b3b4b768ec3050bf629380bac"
PINS = {
    "config.json": "8eb740e8bbe4cff95ea7b4588d17a2432deb16e8075bc5828ff7ba9be94d982a",
    "model.safetensors": "5af571cbf074e6d21a03528d2330792e532ca608f24ac70a143f6b369968ab8c",
    "tokenizer.json": "9ca9acddb6525a194ec8ac7a87f24fbba7232a9a15ffa1af0c1224fcd888e47c",
    "tokenizer_config.json": "4ec77d44f62efeb38d7e044a1db318f6a939438425312dfa333b8382dbad98df",
}
DIM = 2048


def features(text):
    words = re.findall(r"[a-z0-9]+", text.lower())
    return sorted({int.from_bytes(hashlib.sha256(w.encode()).digest()[:4], "big") % DIM for w in words})


def probability(model, indices):
    z = model["bias"] + sum(model["weights"][j] for j in indices)
    return 1 / (1 + math.exp(-max(-60, min(60, z))))


def verify_base(base):
    for name, expected in PINS.items():
        with (base / name).open("rb") as f:
            digest = hashlib.file_digest(f, "sha256").hexdigest()
        if digest != expected:
            raise ValueError("Base file checksum mismatch: " + name)


def runtime(base):
    os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", TOKENIZERS_PARALLELISM="false")
    import torch
    from transformers import AutoTokenizer, AutoModelForCausalLM
    torch.set_num_threads(4)
    torch.manual_seed(42)
    verify_base(base)
    tok = AutoTokenizer.from_pretrained(base, local_files_only=True, trust_remote_code=False)
    model = AutoModelForCausalLM.from_pretrained(
        base, local_files_only=True, trust_remote_code=False, use_safetensors=True,
        dtype=torch.float32, attn_implementation="eager")
    return torch, tok, model


def encode(tok, field, text):
    prompt = "Is " + field + " true for this request? Answer yes or no.\n" + text
    ids = tok.apply_chat_template([{"role": "user", "content": prompt}], add_generation_prompt=True)
    if len(ids) > 256:
        raise ValueError("Request exceeds 256 tokens")
    return ids


def score(torch, model, inputs):
    model.eval()
    with torch.inference_mode():
        return [bool(model(input_ids=torch.tensor([ids]), use_cache=False, logits_to_keep=1)
                     .logits[0, -1, [4607, 10407]].argmax().item()) for ids in inputs]


def prompt_ids(tok, messages):
    if isinstance(messages, str):
        messages = [{"role": "user", "content": messages}]
    if not isinstance(messages, list) or not messages or messages[-1]["role"] != "user":
        raise ValueError("Provide a user message or a conversation ending with one")
    ids = tok.apply_chat_template(messages, add_generation_prompt=True)
    if len(ids) >= 256:
        raise ValueError("Leave room for a response within 256 tokens")
    return ids


def generate(torch, model, tok, inputs):
    model.eval()
    answers = []
    with torch.inference_mode():
        for ids in inputs:
            tokens = torch.tensor([ids])
            output = model.generate(input_ids=tokens, attention_mask=torch.ones_like(tokens),
                                    do_sample=False, max_new_tokens=min(64, 256 - len(ids)), pad_token_id=tok.eos_token_id)
            answers.append(tok.decode(output[0, len(ids):], skip_special_tokens=True))
    return answers


def verified_manifest(folder):
    meta = json.loads((folder / "manifest.json").read_text())
    for name, digest in meta["sha256"].items():
        if Path(name).name != name or hashlib.sha256((folder / name).read_bytes()).hexdigest() != digest:
            raise ValueError("Invalid export checksum")
    return meta


def load_adapter(folder, base):
    torch, tok, model = runtime(base)
    from peft import PeftModel
    return torch, tok, PeftModel.from_pretrained(model, folder, local_files_only=True)


def merge_response(folder, base, destination):
    if verified_manifest(folder)["kind"] != "response":
        raise ValueError("Only response models can be merged for chat serving")
    if destination.exists():
        raise FileExistsError("Choose a new output directory")
    _, tok, model = load_adapter(folder, base)
    merged = model.merge_and_unload(safe_merge=True)
    destination.mkdir(mode=0o700)
    merged.save_pretrained(destination, safe_serialization=True)
    tok.save_pretrained(destination)


def predict(folder, texts, base=None):
    meta = verified_manifest(folder)
    if meta["kind"] != "response" and not all(isinstance(v, str) for v in texts):
        raise ValueError("Expected a JSON array of strings")
    if meta["kind"] == "multilabel":
        models = json.loads((folder / "models.json").read_text())
        return [{name: probability(model, indices) >= 0.5 for name, model in models.items()}
                for indices in map(features, texts)]
    if meta["kind"] == "classifier":
        model = json.loads((folder / "model.json").read_text())
        return [probability(model, features(text)) >= 0.5 for text in texts]
    if not base:
        raise ValueError("Specify the pinned local base model directory")
    torch, tok, model = load_adapter(folder, base)
    if meta["kind"] == "response":
        return generate(torch, model, tok, [prompt_ids(tok, text) for text in texts])
    return score(torch, model, [encode(tok, meta["field"], text) for text in texts])


if __name__ == "__main__":
    folder = Path(__file__).resolve().parent
    if sys.argv[1:2] == ["--merge"]:
        if len(sys.argv) != 4:
            sys.exit("Usage: python -I predict.py --merge BASE NEW_DIRECTORY")
        merge_response(folder, Path(sys.argv[2]), Path(sys.argv[3]))
        sys.exit(0)
    if sys.argv[1:] == ["--traces"]:
        records = [json.loads(line) for line in sys.stdin if line.strip()]
        inputs = [next(m["content"] for m in reversed(row["request"]["messages"])
                       if m["role"] == "user").strip() for row in records]
        meta = json.loads((folder / "manifest.json").read_text())
        if meta["kind"] not in ("classifier", "multilabel"):
            raise ValueError("Use a classifier export for trace inference")
        for row, result in zip(records, predict(folder, inputs)):
            fields = result if isinstance(result, dict) else {meta["field"]: result}
            request = dict(row["request"], model="local-classifier")
            print(json.dumps({"id": row["id"], "model": request["model"], "request": request,
                              "response": {"choices": [{"message": {"role": "assistant",
                                           "content": json.dumps(fields)}, "finish_reason": "stop"}]}}))
        sys.exit(0)
    values = json.load(sys.stdin)
    if not isinstance(values, list):
        raise ValueError("Expected a JSON array")
    print(json.dumps(predict(folder, values,
                             Path(sys.argv[1]) if len(sys.argv) > 1 else None)))
