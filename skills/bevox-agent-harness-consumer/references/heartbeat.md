# Batimento — quais instâncias do harness estão vivas

O harness não expõe porta HTTP. Para dizer que está vivo, cada instância grava
uma chave no **mesmo Redis da fila BullMQ**. Quem consome (o backend, um painel)
lê esse Redis. Não existe rota HTTP de batimento.

Contrato: `components.schemas.HarnessHeartbeat` e a seção "Batimento" de
`info.description` em `openapi/agent-harness-v1.yaml` (1.2.0).

## Chaves

| Chave | Tipo | Conteúdo |
|---|---|---|
| `harness:heartbeat:<instance_id>` | string, `EX 45` | JSON no formato `HarnessHeartbeat` |
| `harness:heartbeat:index` | sorted set | membros = `instance_id`; score = último batimento em ms desde a época Unix |

## Tempos

- A instância grava a chave **ao subir** e depois **a cada 15 segundos**.
- A chave vale **45 segundos**: uma instância que deixa de bater some depois de,
  no máximo, 45 s sem batimento (três batimentos perdidos).
- No **desligamento**, a instância apaga a própria chave e sai do índice antes
  de esperar as execuções em andamento. Ela deixa de aparecer na hora, mesmo
  que ainda termine jobs que já pegou.
- A cada batimento, entradas do índice com score mais antigo que **uma hora**
  são removidas. Um processo que morreu sem desligar deixa o id no índice por
  até uma hora, mas sem chave.

## Como ler as instâncias vivas

```
ZRANGE harness:heartbeat:index 0 -1
MGET harness:heartbeat:<id1> harness:heartbeat:<id2> ...
```

1. Liste os ids do índice.
2. Busque as chaves de todos de uma vez (`MGET`).
3. **Viva = a chave existe.** O índice só diz onde procurar; um id do índice
   cuja chave é `nil` é de uma instância parada. Ignore-o.
4. Faça o parse do JSON e valide contra `HarnessHeartbeat`. Ignore um valor que
   não é JSON ou que não segue o schema; não falhe a leitura inteira por causa
   dele.

Não dependa do score do índice para decidir se uma instância está viva: use só
a existência da chave.

## Valor (`HarnessHeartbeat`)

Exatamente cinco campos, todos obrigatórios:

| Campo | Exemplo | Observação |
|---|---|---|
| `instance_id` | `6f0c1d0e-6f0a-4a3e-9d55-2f1f0f6f7a11` | até 120 caracteres |
| `version` | `0.1.0` | versão do harness (`package.json`); `unknown` se não puder ser lida |
| `contract_version` | `1.2.0` | versão do contrato OpenAPI que a instância implementa |
| `started_at` | `2026-12-09T14:00:00.000Z` | início do batimento; não muda enquanto o processo vive |
| `beat_at` | `2026-12-09T14:05:15.000Z` | último batimento |

O valor não carrega nome de máquina, endereço, organização nem dado de execução.

## `instance_id`

É um **UUID opaco sorteado quando o processo sobe**. Não deriva do hostname nem
do container, e muda a cada reinício: o mesmo container reiniciado aparece como
uma instância nova. Não guarde o id como identidade duradoura de uma réplica.
