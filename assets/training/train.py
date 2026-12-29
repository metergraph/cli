"""Offline training worker. Only the train partition is used by the optimizer."""
import json
import sys
import time
from pathlib import Path
from importlib.metadata import version

sys.path.insert(0, str(Path(__file__).resolve().parent))
from predict import BASE, REVISION, DIM, features, probability, runtime, encode, score, prompt_ids, generate


def classifier(train, test, out):
    model = {"recipe": "hashed-logistic-v1", "features": "ASCII alphanumeric words, lowercase, binary presence, SHA256 first uint32 BE mod 2048",
             "threshold": 0.5, "bias": 0.0, "weights": [0.0] * DIM}
    inputs = [(features(text), y) for text, y in train]
    for epoch in range(30):
        for indices, y in inputs:
            delta = (y - probability(model, indices)) * 0.1 / (1 + epoch * 0.1)
            model["bias"] += delta
            for j in indices:
                model["weights"][j] += delta
    (out / "model.json").write_text(json.dumps(model))
    return [probability(model, features(text)) >= 0.5 for text in test]


def lora(train, test, field, base, out, response):
    pins = {"torch": "2.8.0", "transformers": "4.57.3", "peft": "0.18.0", "safetensors": "0.7.0"}
    if any(version(k).split("+")[0] != v for k, v in pins.items()):
        raise ValueError("Use the pinned Python dependencies")
    torch, tok, model = runtime(base)
    from peft import get_peft_model, LoraConfig
    if response:
        examples = []
        for messages, answer in train:
            prompt = prompt_ids(tok, messages)
            full = tok.apply_chat_template(messages + [{"role": "assistant", "content": answer}])
            if full[:len(prompt)] != prompt:
                raise ValueError("Chat template changed the prompt")
            # The pinned template adds a newline after the assistant end token.
            target = full[len(prompt):]
            if target.count(tok.eos_token_id) != 1:
                raise ValueError("Expected exactly one assistant end token")
            target = target[:target.index(tok.eos_token_id) + 1]
            if len(target) > 64 or len(prompt) + len(target) > 256:
                raise ValueError("Short responses require up to 64 answer tokens and 256 total")
            examples.append((prompt + target, [-100] * len(prompt) + target))
        inputs = [prompt_ids(tok, messages) for messages in test]
    else:
        examples = [(encode(tok, field, text), 10407 if y else 4607) for text, y in train]
        inputs = [encode(tok, field, text) for text in test]
    if not out:
        return {"versions": pins, "maxTokens": max(len(ids) for ids, _ in examples)}
    config = LoraConfig(task_type="CAUSAL_LM", r=8, lora_alpha=16, target_modules=["q_proj", "v_proj"],
                        layers_to_transform=list(range(24, 30)), lora_dropout=0.0)
    tuned = get_peft_model(model, config)
    tuned.train()
    optimizer = torch.optim.AdamW([p for p in tuned.parameters() if p.requires_grad], lr=0.002)
    start = time.monotonic()
    for _ in range(3):
        for i in torch.randperm(len(examples)).tolist():
            ids, target = examples[i]
            optimizer.zero_grad()
            if response:
                loss = tuned(input_ids=torch.tensor([ids]), labels=torch.tensor([target]), use_cache=False).loss
            else:
                logits = tuned(input_ids=torch.tensor([ids]), use_cache=False, logits_to_keep=1).logits[:, -1]
                loss = torch.nn.functional.cross_entropy(logits, torch.tensor([target]))
            if not torch.isfinite(loss):
                raise ValueError("Invalid loss")
            loss.backward()
            torch.nn.utils.clip_grad_norm_(tuned.parameters(), 1.0)
            optimizer.step()
    elapsed = time.monotonic() - start
    tuned.save_pretrained(out, safe_serialization=True, save_embedding_layers=False)
    path = out / "adapter_config.json"
    cfg = json.loads(path.read_text())
    cfg.update(base_model_name_or_path=BASE, revision=REVISION)
    path.write_text(json.dumps(cfg, indent=2))
    return {"versions": pins, "base": BASE, "baseRevision": REVISION, "seconds": elapsed,
            "predictions": generate(torch, tuned, tok, inputs) if response else score(torch, tuned, inputs)}


def main():
    data = json.load(sys.stdin)
    out = Path(data["out"]) if data["out"] else None
    started = time.monotonic()
    if data["kind"] in ("lora", "response"):
        result = lora(data["train"], data["test"], data.get("field"), Path(data["base"]), out, data["kind"] == "response")
    elif out:
        result = {"predictions": classifier(data["train"], data["test"], out)}
    else:
        result = {}
    result["python"] = sys.version.split()[0]
    result["workerSeconds"] = time.monotonic() - started
    print(json.dumps(result))


if __name__ == "__main__":
    main()
