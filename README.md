# Rebound Ledger — pump.fun paper-trading bot

Entry for the make.fun bounty [Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ansyahh/pump-rebound-ledger/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ansyahh/pump-rebound-ledger/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

## Strategy

Chasing fresh pump.fun momentum mostly means providing exit liquidity: by
the time a buy fills two slots later, the move is over. This bot keeps a
ledger of every coin it sees — peak price, real SOL reserve, distinct
buyers, creator behaviour — and only buys a coin that already proved
demand (reserve at least 6 SOL, at least eight distinct buyers), has
pulled back to half its peak or less, and has just ticked back up on a
buy. Exits are mechanical: bank +30%, cut -8%, trail a runner that fades
from its best price, leave at once if the creator sells or the curve
completes, and free the slot after a time stop. Criteria relax late in
the window so the 20-coin round-trip guardrail still fills. One trade per
coin, small stakes scaled to liquidity, and a tight 3% slippage cap keep
drawdown shallow. On the kit's dev window this finished at +0.021 SOL
over 32 round trips with 0.52% max drawdown.

`main.ts` is self-contained (Node 22+, no dependencies) and speaks the
make.fun replay protocol (`agent-fun/replay/v2`) directly over
stdin/stdout: a hello line, then one batch per slot answered with that
slot's orders.

## License

MIT — see [LICENSE](LICENSE).
