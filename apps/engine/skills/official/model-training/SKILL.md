---
name: model-training
description: Use when training or fine-tuning machine learning models, including LLM fine-tuning with LoRA or QLoRA, SFT and DPO, PyTorch training loops, dataset preparation and experiment tracking.
---

# Model Training

## When to use

- Fine-tuning or training models, preparing training datasets, debugging training runs.

First confirm that prompting or retrieval cannot meet the goal; fine-tuning is expensive to maintain.

## Procedure

1. Define the target behaviour and an evaluation set held out from training before touching data.
2. Data: deduplicate, filter low quality, check for leakage between train and eval, balance classes or tasks, and format exactly as the model's chat template expects. Inspect samples by hand.
3. Start from the smallest suitable base model. For LLMs prefer parameter-efficient methods (LoRA or QLoRA) with established libraries (Hugging Face TRL, PEFT, Axolotl, Unsloth).
4. Establish a baseline: evaluate the base model first.
5. Hyperparameters: start from library or paper defaults; tune learning rate first; use warmup and a scheduler; watch for overfitting via eval loss.
6. Reproducibility: fix seeds, log config, data version, code commit and metrics (Weights & Biases, MLflow or TensorBoard).
7. Resource use: mixed precision (bf16 where supported), gradient accumulation instead of oversized batches, gradient checkpointing for memory; check GPU utilisation (`nvidia-smi`) to find input pipeline bottlenecks.
8. Save checkpoints regularly; evaluate checkpoints on the held-out set and pick by eval metric, not final step.

## Validation

- Fine-tuned model beats the baseline on the held-out evaluation set without regressions on a general-capability check.
- Training run is reproducible from the logged config.
