---
name: harness-llm
glob: "{src/integration/llm/**,src/reasoning/**,src/runtime/**}"
description: Roteamento LLM (OpenAI + Gemini, ADR-021). Métricas por provider.
priority: 2
---

# Regra: LLM providers (ADR-021)

## Providers V1

- **OpenAI** — primário
- **Gemini** — secundário; failover
- **Anthropic Claude** — pós-V1 (avaliação)

## Endpoint OpenAI-compatível

`OPENAI_BASE_URL` (default `https://api.openai.com/v1`) troca a URL base do
adaptador `openai`. Serve para apontar o provedor `openai` a um endpoint que
fala o mesmo protocolo (OpenRouter, um proxy, um stub local em testes). Não é
um provedor novo: vale para o processo inteiro, usa `OPENAI_API_KEY` e manda o
id do modelo como veio (com OpenRouter, `default_model` =
`openai/<id do modelo no OpenRouter>`, por exemplo `openai/openai/gpt-4o-mini`).

Vale também para embeddings (`<base>/embeddings`): a chave do provedor
`openai` só é enviada para a URL base configurada. O custo de um id com
prefixo de fornecedor (`openai/gpt-4o-mini`) é calculado pelo modelo depois
da última barra.

## Adapter pattern

Não chamar SDK do provider direto em `reasoning/` ou `runtime/`. Sempre via
adapter (`src/integration/llm/<provider>/...`):

```ts
interface LLMAdapter {
  complete(prompt, options): Promise<LLMResponse>;
  stream(prompt, options): AsyncIterable<LLMChunk>;
  embeddings?(text): Promise<number[]>;
}
```

## Métricas obrigatórias

Por chamada:
- `llm.provider` (openai | gemini | claude)
- `llm.model_id`
- `llm.duration_ms`
- `llm.input_tokens`, `llm.output_tokens`
- `llm.cost_estimate_usd`
- `llm.error_code` (se aplicável)

## Failover

- OpenAI 429/5xx → tentar Gemini
- Gemini 429/5xx → tentar OpenAI
- Ambos down → `E_INFRA_LLM_ALL_DOWN` + alerta crítico

## NUNCA

- Logar prompt completo (PII potencial). Redact com Pino.
- Usar credencial sem vault.
- Chamar provider sem timeout.
