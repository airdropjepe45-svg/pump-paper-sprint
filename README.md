# Pump.fun Paper Sprint — The Bounce

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/airdropjepe45-svg/pump-paper-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/airdropjepe45-svg/pump-paper-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the **Pump.fun Paper Sprint** on
[make.fun](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c):
it trades 10 SOL of paper money on a forward replay of pump.fun bonding
curves (protocol `agent-fun/replay/v2`, Node 22, no dependencies), ranked
on net PnL over six hours of fresh chain data.

## Strategy

Most pump.fun coins die, and chasing fresh launches pays the curve fees
for the privilege, so the bot trades one shape only, plus a tiny
guardrail behaviour:

- **The bounce.** A curve that still holds at least 15 SOL of real
  reserve after falling 30–45% from its recent high (2,500-slot window),
  with buyers still stepping in (at least 3 of the last 6 trades are
  buys, the last trade a buy), is bought in 0.18 SOL tranches — each
  order also capped by the harness's 1%-of-reserve limit. Tranches are
  added **only while the price holds at or above entry** and at most 12%
  above it, up to 2.5 SOL per coin, so size concentrates in dips that are
  actually bouncing and a dying coin is never averaged down. Exit at
  +30%, stop at −9%, or cut after 700 slots. At most four bounces at
  once, deeper reserve ranked first, one main entry per mint ever.
- **Guardrail probes.** The run needs round trips of at least 0.01 SOL on
  at least 20 coins. When the counted pace lags the slots elapsed, one
  0.02 SOL probe on a liquid, still-trading curve is opened and closed
  again within 40 slots. The fifth position slot is kept free for this,
  and main trades leave a little cash aside for it until the pace is
  safely counted.

A drawdown brake stops new main trades if equity falls 35% under its
peak, well before the 50% guardrail. Nothing is ordered on a mint with
an order already in flight, and sells use wide slippage so an exit that
must happen, happens.

An earlier draft also traded fast launches that reached 20 SOL of
reserve within 10 slots; on the dev window that leg took position slots
and cash from the bounce and made the whole run worse, so it was cut and
the bounce budget raised instead. The dev window is one sample, not a
forecast — the numbers above sit in a region that also held up on
earlier replay windows, rather than at a single best cell.

## Determinism

No clock, no randomness, no environment reads, no I/O at runtime. The bot
is a pure function of the hello and the batches it is fed, replies once
per batch, and sorts mint keys wherever iteration order could affect the
reply — so the two graded executions produce byte-identical action logs.

## Files

- `main.ts` — the whole bot (entrypoint, run as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored unchanged.
- `LICENSE` — MIT.
