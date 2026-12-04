# Tester management

### Tester accounts and moderation (operator script)

```sh
pnpm --filter @josschat/api testers create <email>
pnpm --filter @josschat/api testers create-admin <email>
pnpm --filter @josschat/api testers disable <email>
pnpm --filter @josschat/api testers enable <email>
pnpm --filter @josschat/api testers revoke-sessions <email>
pnpm --filter @josschat/api testers list-reports [--limit <n>]
pnpm --filter @josschat/api testers remove-block <emailA> <emailB>
```

- `create` makes a tester account with role `user`. The password is read from a hidden prompt (asked twice) or, when standard input is not a terminal, from standard input. It is never a command-line argument and is never printed. Share it with the tester privately.
- `create-admin` makes an Administrator account with role `admin`, using the same email rules and the same password prompt or standard input as `create`. It is the only way to create an Administrator: no HTTP route creates one or changes a role. An Administrator signs in through `/login` and is sent to the dashboard at `/admin`. Administrators cannot connect to the chat or join matchmaking. The dashboard manages Testers only. `disable`, `enable` and `revoke-sessions` also work on an Administrator account.
- `disable` bans the account and revokes all of its sessions, which also closes its open chat connection. `enable` lifts the ban.
- `revoke-sessions` signs the account out everywhere without disabling it.
- `list-reports` prints reports newest first as tab-separated metadata (time, reporter, reported, match ID, reason). There are no screenshots or recordings. The output names testers, so keep it private.
- `remove-block` removes the block between two accounts, whichever of them blocked the other.

Running without a valid command prints the usage. Exit codes: 0 success, 1 failure, 2 usage error, 130 prompt cancelled. Testers confirm the adult self-attestation in the app on first use. The attestation is self-declared and is not age verification.
