---
name: public-repo-secrets
glob: "**"
description: Repositório público. Nenhum segredo, dado privado ou caminho local entra em commit. Guarda = .gitignore + hook gitleaks + job de CI.
priority: 1
---

# Regra: repositório público, sem segredos

## Contexto

Este repositório é **público** e o histórico do git é **permanente**. Tudo que entra em um
commit, em qualquer branch, fica visível para qualquer pessoa e é copiado por clones, forks e
indexadores em minutos. Não existe "apagar depois".

## Credenciais

- **NUNCA** commitar chave de API, token, senha, chave privada ou connection string com
  credencial. Vale para código, testes, fixtures, docs, comentários, mensagens de commit, logs e
  cassettes de LLM gravadas.
  _Motivo:_ robôs varrem repositórios públicos atrás de credenciais; uma chave exposta é usada
  em minutos.
- Testes usam valores **obviamente falsos** (`sk-test-stub`, `test-token`, `changeme`).
  _Motivo:_ valor com cara de real dispara o scanner e, na revisão, não dá para distinguir de um
  vazamento.
- `.env.example` e `.env.ci` guardam só os **nomes** das variáveis, com valor vazio ou fictício.
  O `.env` real nunca é versionado.
  _Motivo:_ o exemplo documenta a configuração sem carregar o segredo.
- Cassettes de LLM passam pelo sanitizer (`src/integration/llm/cassette-sanitizer.ts`) antes de
  ir para o disco. Ler o JSON gravado antes de commitar.
  _Motivo:_ a resposta do modelo ou um argumento de tool pode repetir uma chave ou um dado
  pessoal.

## Dados privados

- **NUNCA** commitar dado de cliente ou de parceiro, dado pessoal (nome, telefone, e-mail,
  documento), hostname ou IP interno, nem caminho absoluto da máquina de quem desenvolve.
  _Motivo:_ dado pessoal exposto é incidente de privacidade (LGPD) e não tem rotação possível;
  hostname, IP e caminho local revelam a infraestrutura e quem trabalha nela.
- Exemplos e fixtures usam dados sintéticos: nomes inventados, domínio `example.com`, IDs
  fictícios, caminhos relativos.
  _Motivo:_ dado sintético serve ao teste do mesmo jeito e não expõe ninguém.

## Specs, PRDs e ADRs

- São consumidos **por referência**: citar o número da ADR (ex.: `ADR-006`), nunca colar o texto.
  _Motivo:_ esses documentos podem carregar contexto interno; o número basta para quem tem
  acesso e não revela nada para quem não tem.

## Antes de commit e de push

- Adicionar arquivos **pelo nome** (`git add <arquivo>`). Nunca `git add -A` nem `git add .`.
  _Motivo:_ o stage em massa leva junto arquivo local que ninguém revisou.
- Ler `git diff --cached` inteiro antes de cada commit.
  _Motivo:_ é a última leitura antes de o conteúdo virar histórico permanente.
- Antes do push, varrer o intervalo inteiro que vai subir:

  ```bash
  gitleaks git --redact --no-banner --verbose --log-opts="origin/main..HEAD"
  ```

  _Motivo:_ o hook só vê o commit da vez; commit feito em outra máquina, rebase ou cherry-pick
  não passou por ele.

- **NUNCA** contornar o hook com `--no-verify`.
  _Motivo:_ o hook é a barreira local. Falso positivo se resolve na allowlist (abaixo), que fica
  registrada e passa por revisão.
- Sempre rodar o gitleaks com `--redact`.
  _Motivo:_ sem ele o valor encontrado é impresso no terminal e no log público do CI, o que é um
  segundo vazamento.

## Se algo vazou

1. **Parar.** Não fazer push novo nem tentar esconder com outro commit.
2. **Avisar quem mantém o repositório** na hora, por canal privado (nunca em issue pública).
3. **Rotacionar a chave primeiro.** Limpeza de histórico vem depois, se quem mantém decidir.

_Motivo:_ reescrever o histórico **não desfaz** a exposição. O conteúdo já pode estar em clones,
forks e caches; só a rotação invalida o que vazou.

## Como a guarda funciona aqui

- **`.gitignore`** ignora todo arquivo de env (menos `.env.example`, `.env.ci` e `.envrc`, que
  são versionados e não têm segredo), chaves e certificados (`*.pem`, `*.key`, `*.p12`, `*.pfx`)
  e material local (`secrets/`, `*.secret.env`).
- **`.husky/pre-commit`** roda `gitleaks git --pre-commit --staged --redact` no que está em stage
  e bloqueia o commit se achar algo. Sem `gitleaks` instalado, avisa que pulou a varredura e
  deixa passar.
- **`.github/workflows/secrets.yml`** roda em todo push e pull request: baixa o gitleaks em versão
  fixa, confere o sha256 e varre o histórico completo do commit em teste. Qualquer achado
  reprova o job.
- **`.gitleaksignore`** é a allowlist: fingerprints exatos de achados já triados como valores
  falsos.

O hook é conveniência local; quem garante é o CI. Instalar o
[gitleaks](https://github.com/gitleaks/gitleaks) para receber o aviso antes do commit, e não
depois do push.

### Liberar um valor falso de teste

Só para valor **obviamente falso**. Na dúvida, tratar como real e seguir "Se algo vazou".

1. Primeiro, trocar o valor por um que não pareça credencial (curto, legível, sem cara de
   aleatório). Na maioria dos casos isso resolve e a allowlist nem é necessária.
2. Se o scanner ainda acusar, copiar o `Fingerprint` da saída (ele não contém o valor):
   - no hook (stage): `<arquivo>:<regra>:<linha>`. Essa forma também vale para o histórico e
     continua válida depois de rebase ou squash;
   - em commit que já está no histórico: `<commit>:<arquivo>:<regra>:<linha>`.
3. Acrescentar essa linha em `.gitleaksignore`, com um comentário `#` acima dizendo por que o
   valor é falso, e commitar junto com o teste.
4. **NUNCA** desabilitar uma regra inteira nem liberar um diretório (`tests/`, `docs/`).
   _Motivo:_ liberação ampla esconde o próximo vazamento real no mesmo lugar.
