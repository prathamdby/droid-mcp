/**
 * Isolated-checkout execution for `workspace`.
 *
 * Every command runs through `execFile` with a fixed argument vector — never
 * a shell — inside the already-canonicalized repository directory. Ref names
 * are validated against the same rules as a strict reference parser before
 * they reach the command line, and every ref is verified to resolve before
 * it is used. Removal is confined to the exact checkout path this module
 * created; the source repository directory is never an argument to removal.
 */

import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { promisify } from "node:util"

import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

const execFileAsync = promisify(execFile)

export class GitError extends Error {
  readonly _tag = "GitError"
  readonly reason: string

  constructor(reason: string) {
    super(reason)
    this.reason = reason
    this.name = "GitError"
  }
}

export type BranchMode = "copy" | "existing"

export interface IsolatedSpec {
  /** Canonicalized repository directory. */
  readonly repoPath: string
  /** Canonicalized parent directory the checkout is created inside. */
  readonly worktreeParent: string
  readonly branchMode: BranchMode
  readonly baseBranch?: string | undefined
  readonly baseBranchFromOrigin?: boolean | undefined
  readonly newBranch?: string | undefined
}

export interface IsolatedResult {
  /** Canonicalized absolute path of the created checkout directory. */
  readonly path: string
  readonly branch: string
  readonly createdBranchCommit?: string
}

const stderrOf = (cause: Error): string => {
  if (!("stderr" in cause)) return ""

  const stderr: unknown = cause.stderr

  return Schema.is(Schema.String)(stderr) ? stderr.trim() : ""
}

const gitFailure = (cause: unknown): GitError => {
  if (!(cause instanceof Error)) return new GitError("git command failed")

  const stderr = stderrOf(cause)

  return new GitError(stderr.length > 0 ? stderr : cause.message)
}

const git = (
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<{ readonly stdout: string }, GitError> =>
  Effect.tryPromise({
    try: () =>
      execFileAsync("git", [...args], {
        cwd,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      }),
    catch: gitFailure,
  })

const requireBranch = (
  repo: string,
  label: string,
  name: string,
): Effect.Effect<string, GitError> =>
  Effect.gen(function* () {
    if (
      name.length === 0 ||
      name.length > 128 ||
      name.startsWith("-") ||
      name.startsWith("refs/")
    ) {
      return yield* Effect.fail(new GitError(label + " must name a branch"))
    }

    yield* git(repo, ["check-ref-format", "refs/heads/" + name]).pipe(
      Effect.mapError(() => new GitError(label + " must name a branch")),
    )

    yield* git(repo, ["check-ref-format", "--branch", name]).pipe(
      Effect.mapError(() => new GitError(label + " must name a branch")),
    )

    return name
  })

const exactRef = (repo: string, ref: string): Effect.Effect<string, GitError> =>
  git(repo, ["show-ref", "--verify", "--hash", ref]).pipe(
    Effect.map(({ stdout }) => stdout.trim()),
    Effect.mapError(() => new GitError("ref does not resolve: " + ref)),
  )

const newToken = (): string => randomBytes(5).toString("hex")

export const gitLocations = (cwd: string) =>
  Effect.gen(function* () {
    const root = yield* git(cwd, ["rev-parse", "--show-toplevel"])
    const directory = yield* git(cwd, ["rev-parse", "--absolute-git-dir"])
    const common = yield* git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])

    return {
      root: root.stdout.replace(/\n$/, ""),
      directory: directory.stdout.replace(/\n$/, ""),
      common: common.stdout.replace(/\n$/, ""),
    }
  })

const deleteOwnedBranch = (repo: string, branch: string, commit: string) =>
  git(repo, ["update-ref", "--no-deref", "-d", "refs/heads/" + branch, commit]).pipe(Effect.asVoid)

/**
 * Creates one isolated checkout. The caller has already canonicalized and
 * admitted every input path; this module never decides admission itself.
 */
export const createIsolatedCheckout = (
  spec: IsolatedSpec,
): Effect.Effect<IsolatedResult, GitError> =>
  Effect.gen(function* () {
    if (!isAbsolute(spec.repoPath)) {
      return yield* Effect.fail(new GitError("repoPath must be an absolute path"))
    }

    if (!isAbsolute(spec.worktreeParent)) {
      return yield* Effect.fail(new GitError("worktreeDir must be an absolute path"))
    }

    const token = newToken()

    const branch =
      spec.newBranch !== undefined
        ? yield* requireBranch(spec.repoPath, "newBranch", spec.newBranch)
        : spec.branchMode === "existing"
          ? yield* Effect.fail(new GitError("existing branch mode requires newBranch"))
          : "ws/" + token

    const base =
      spec.baseBranch === undefined
        ? undefined
        : yield* requireBranch(spec.repoPath, "baseBranch", spec.baseBranch)

    const start =
      base === undefined
        ? (yield* git(spec.repoPath, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim()
        : yield* exactRef(
            spec.repoPath,
            (spec.baseBranchFromOrigin === true ? "refs/remotes/origin/" : "refs/heads/") + base,
          )

    if (spec.branchMode === "existing") yield* exactRef(spec.repoPath, "refs/heads/" + branch)

    yield* Effect.try({
      try: () => {
        mkdirSync(spec.worktreeParent, { recursive: true })
      },
      catch: (cause) =>
        new GitError(cause instanceof Error ? cause.message : "cannot create checkout parent"),
    })

    const path = join(spec.worktreeParent, token)

    const createdBranchCommit = spec.branchMode === "copy" ? start : undefined

    if (createdBranchCommit !== undefined) {
      yield* git(spec.repoPath, [
        "update-ref",
        "--no-deref",
        "refs/heads/" + branch,
        createdBranchCommit,
        "",
      ])
    }

    yield* git(spec.repoPath, ["worktree", "add", "--no-guess-remote", path, branch]).pipe(
      Effect.catch((failure) =>
        Effect.gen(function* () {
          const cleanup = yield* Effect.exit(
            removeIsolatedCheckout({
              repoPath: spec.repoPath,
              path,
              absentIsOk: true,
              rollbackBranch:
                createdBranchCommit === undefined
                  ? undefined
                  : { name: branch, commit: createdBranchCommit },
            }),
          )

          return yield* Effect.fail(
            Exit.isSuccess(cleanup)
              ? failure
              : new GitError(
                  failure.message +
                    "; cleanup incomplete: " +
                    Option.match(Cause.findErrorOption(cleanup.cause), {
                      onNone: () => "workspace cleanup interrupted",
                      onSome: (error) => error.message,
                    }),
                ),
          )
        }),
      ),
    )

    return createdBranchCommit === undefined
      ? { path, branch }
      : { path, branch, createdBranchCommit }
  })

/**
 * Removes the owned checkout and, on rollback only, its newly created branch.
 */
export const removeIsolatedCheckout = (spec: {
  readonly repoPath: string
  readonly path: string
  readonly absentIsOk?: boolean
  readonly rollbackBranch?: { readonly name: string; readonly commit: string } | undefined
}): Effect.Effect<void, GitError> =>
  Effect.gen(function* () {
    const remove = Effect.gen(function* () {
      if (spec.absentIsOk === true) {
        const list = yield* git(spec.repoPath, ["worktree", "list", "--porcelain", "-z"])

        if (!list.stdout.split("\0").includes("worktree " + spec.path)) return
      }

      yield* git(spec.repoPath, ["worktree", "remove", "--force", spec.path])
    })

    const worktree = yield* Effect.exit(remove)

    const branch =
      spec.rollbackBranch === undefined
        ? Exit.void
        : yield* Effect.exit(
            deleteOwnedBranch(spec.repoPath, spec.rollbackBranch.name, spec.rollbackBranch.commit),
          )

    const issues: Array<string> = []

    if (Exit.isFailure(worktree)) issues.push("worktree " + JSON.stringify(spec.path))

    if (Exit.isFailure(branch) && spec.rollbackBranch !== undefined) {
      issues.push("branch " + JSON.stringify(spec.rollbackBranch.name))
    }

    if (issues.length > 0) {
      return yield* Effect.fail(
        new GitError(
          "git could not remove the owned worktree or roll back its branch; check " +
            issues.join(" and "),
        ),
      )
    }
  })
