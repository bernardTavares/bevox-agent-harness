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

## Roteamento de modelos por papel

Cada chamada ao LLM declara um papel (`role` no pedido à ponte):

| Papel | Quem chama |
|---|---|
| `classify` | MessageAnalyzer |
| `extract` | MemoryExtractor |
| `reason` | passo do ReAct; chamada única do Direct |
| `plan` | plano e replanejamento do Plan-and-Execute; plano do ReWOO |
| `execute` | passo do Plan-and-Execute e do ReWOO |
| `evaluate` | nota de divergência do Plan-and-Execute |

`LLM_MODEL_ROUTING` é um JSON por papel, mais um `default` opcional. Cada rota
pode definir `model`, `reasoning_effort` e `max_tokens`. Papel sem rota usa o
`default_model` da organização. `default` vale para toda chamada e não aceita
`model`. O `model` de uma rota leva o prefixo do provedor (`openai/...`): sem
prefixo o gateway cairia no modelo padrão, então o valor é recusado.
`max_tokens` da rota substitui o limite fixo da chamada. O valor é validado na
subida do processo; inválido, o processo não sobe.

Chamada nova ao LLM: declarar o papel. Se nenhum dos seis servir, acrescentar
o papel em `src/integration/llm/llm-call.ts` e em
`src/integration/llm/model-routing.ts`, com teste.

Duas famílias de chamada não têm papel nem passam por `LLM_MODEL_ROUTING`: o juiz
das avaliações (`EVALS_JUDGE_MODEL`) e as tarefas de conhecimento
(`KNOWLEDGE_TASK_MODEL`, `src/knowledge/tasks/`). Elas criam o próprio gateway
para o seu modelo e se identificam por `meta.purpose`.

A rodada de avaliação (`ai.evaluate`, `src/knowledge/tasks/evaluate.ts`) faz
duas chamadas dessa família por pergunta: a resposta, com o modelo do perfil do
agente (propósito `knowledge:evaluate:answer`), e o julgamento, com
`EVALS_JUDGE_MODEL` (`knowledge:evaluate:judge`). A resposta é a única chamada
das tarefas de conhecimento cuja mensagem de sistema não é texto fixo: é o texto
do perfil seguido do bloco de trechos, como numa execução. Como não passa por
`LLM_MODEL_ROUTING`, uma implantação que manda o papel `reason` para outro modelo
tem a rodada respondendo com o modelo do perfil, não com aquele. Id de modelo sem
prefixo de provedor cai no modelo padrão do processo: configurar sempre com
prefixo.

O auditor da base (`src/knowledge/tasks/audit.ts` e `audit-chat.ts`, contrato
1.6.0) é da mesma família e usa o modelo das tarefas (`KNOWLEDGE_TASK_MODEL`):
o relatório faz uma chamada por grupo de itens parecidos (propósito
`knowledge:audit`), algumas por vez (`KNOWLEDGE_AUDIT_PARALLELISM`), e a
conversa faz uma por mensagem (`knowledge:audit:chat`). As duas mensagens de
sistema são texto fixo; os itens, o histórico e a mensagem da pessoa vão como
dado delimitado na mensagem de usuário. O que o modelo escreve passa pelas
regras de `audit-finding.ts` antes de virar resultado.

O esforço de raciocínio só é enviado pelo adaptador do protocolo OpenAI, em
`complete()`: como `reasoning_effort` no endpoint nativo e como objeto
`reasoning` em endpoint compatível.

Cada chamada gera uma linha de log `LLM call` com papel, modelo, tokens e
latência, sem conteúdo de mensagem.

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
