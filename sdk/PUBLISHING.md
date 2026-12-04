# Publishing `@molpha/pm-markets`

The first version (0.1.0) has to be published by hand. npm can't set up a trusted publisher (CI publishing over
OIDC) until the package exists on the registry. Part 3 sets up CI publishing for later versions.

## 1. Before you start

- You need an npm account with publish rights on the `@molpha` scope, with 2FA on. The scope's maintainer is
  `molpha_admin`.
- The local npm token has expired, so log in again:

  ```bash
  npm login
  ```

  ```bash
  npm whoami
  ```

- Choose which commit to publish:
  - **Now:** the head of `agent-markets` (PR molpha/molpha-pm-resolver#9). That's 5efcb6c or later, which includes
    the Node 22 fix (`sdk/src/pm-amm.ts`). pnpm only publishes from `main` by default, so this needs
    `--no-git-checks`.
  - **After PR 9 merges:** publish from `main` and leave out `--no-git-checks`.
- The working tree must be clean:

  ```bash
  git -C /Users/vitaliikoval/dev/molpha/molpha-pm-resolver status --short
  ```

## 2. Publish 0.1.0

Run every command from `sdk/`:

```bash
cd /Users/vitaliikoval/dev/molpha/molpha-pm-resolver/sdk
```

Install, typecheck and test. All 19 tests should pass:

```bash
pnpm install --frozen-lockfile && pnpm run typecheck && pnpm run test
```

Look at the tarball. It should contain only `dist/`, `package.json` and `README.md`, with no `src/`, tests or keys:

```bash
pnpm pack --dry-run
```

Publish. `prepack` rebuilds `dist/` first. `--access public` is needed because a scoped package's first publish is
private by default. If npm asks for a one-time code, type it in the terminal or pass `--otp <code>`.

```bash
pnpm publish --access public --no-git-checks
```

Check the result. The version should be `0.1.0`, and dist-tags should show `latest: 0.1.0`:

```bash
npm view @molpha/pm-markets version dist-tags
```

### If something goes wrong

- **403 / E404 on PUT:** the logged-in account can't publish to `@molpha`. Check with `npm access list packages @molpha`.
- **A broken publish:** a version number can never be reused. npm only allows `npm unpublish` within 72 hours and
  only if nothing depends on the version. To fix a broken release, bump to 0.1.1 and publish again.

## 3. After the publish

Nothing in this repository needs the published package: the keeper and the resolver MCP server (`../mcp`) link
`../sdk`. The publish matters for code outside it, and for publishing `@molpha/resolver-mcp` itself, which must then
depend on a published `@molpha/pm-markets` version instead of `link:../sdk`.

## 4. Optional: CI publishing for 0.1.1 and later

Not set up yet. There is no release workflow in this repository.

1. **Add the workflow.** Add `.github/workflows/release.yml`, modelled on `molpha/sdk`'s. It needs:
   - `permissions: id-token: write` and `contents: read`;
   - Node 22.14 or later;
   - npm 11.5.1 or later;
   - `pnpm publish` from `sdk/`.

   `package.json`'s `repository.url` must exactly match the GitHub repo, and it already points at
   `https://github.com/molpha/molpha-pm-resolver`.
2. **Register the trusted publisher.** Do this once, with 2FA. Use the website: npmjs.com → `@molpha/pm-markets` →
   Settings → Trusted publishing → GitHub Actions, with repository `molpha/molpha-pm-resolver` and workflow
   `release.yml`. Or use the CLI, which needs npm 11.15 or later; the local npm is 11.12.1, so upgrade it first:

   ```bash
   npm install -g npm@latest
   ```

   ```bash
   npm trust github @molpha/pm-markets --file release.yml --repo molpha/molpha-pm-resolver --allow-publish
   ```

   The workflow filename must match exactly, including `.yml`. npm doesn't check it when you save; a mismatch shows
   up only at publish time as `ENEEDAUTH`.
3. **Publish from CI within 2 days.** The trusted-publisher setting expires if no CI publish happens within 2 days.
4. **Optional:** under Settings → Publishing access, choose "Require two-factor authentication and disallow tokens",
   so that only CI can publish.

Provenance is added automatically when publishing from GitHub Actions, as long as the repository is public.
