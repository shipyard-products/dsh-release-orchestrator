import type { StageContext, StageOutcome } from '../state-machine.js'
import { retryWithBackoff, runCommand, runCommandOrThrow } from './command-runner.js'

function sshToHttpsRemoteUrl(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim()
  const scpMatch = trimmed.match(/^git@([^:]+):(.+)$/)
  if (scpMatch) {
    const repo = scpMatch[2].endsWith('.git') ? scpMatch[2] : `${scpMatch[2]}.git`
    return `https://${scpMatch[1]}/${repo}`
  }
  const sshMatch = trimmed.match(/^ssh:\/\/git@([^/]+)\/(.+)$/)
  if (sshMatch) {
    const repo = sshMatch[2].endsWith('.git') ? sshMatch[2] : `${sshMatch[2]}.git`
    return `https://${sshMatch[1]}/${repo}`
  }
  if (trimmed.startsWith('https://')) return trimmed
  return undefined
}

export class TagFreezeAdapter {
  async execute(ctx: StageContext): Promise<StageOutcome> {
    const { project, run, signal, log } = ctx
    const tag = run.tag

    if (run.dryRun) {
      log('info', `[dry-run] Would verify/create annotated tag "${tag}" in ${project.localRepoPath} and push to origin (with HTTPS fallback).`)
      return {
        summary: `[dry-run] Verified annotated tag contract "${tag}" (no tag pushed).`,
        metadata: { tag, dryRun: true },
      }
    }

    const cwd = project.localRepoPath
    const logOpts = {
      cwd,
      signal,
      onStdoutLine: (line: string) => log('info', line),
      onStderrLine: (line: string) => log('warn', line),
    }

    const headSha = (await runCommandOrThrow('git', ['rev-parse', 'HEAD'], { cwd, signal })).stdout.trim()

    // Check if local tag already exists and points to HEAD (idempotent)
    const localTagCheck = await runCommand('git', ['rev-parse', `${tag}^{commit}`], { cwd, signal })
    if (localTagCheck.exitCode === 0) {
      const existingTagCommit = localTagCheck.stdout.trim()
      if (existingTagCommit !== headSha) {
        throw new Error(
          `Tag "${tag}" already exists locally at ${existingTagCommit.slice(0, 8)}, which differs from HEAD ${headSha.slice(0, 8)}. Immutable tag rule forbids moving an existing tag.`,
        )
      }
      log('info', `Annotated tag "${tag}" already points to HEAD (${headSha.slice(0, 8)}).`)
    } else {
      await runCommandOrThrow(
        'git',
        ['tag', '-a', tag, '-m', `Release ${project.displayName} ${tag} (build ${run.buildNumber})`],
        logOpts,
      )
      log('info', `Created annotated tag "${tag}" at ${headSha.slice(0, 8)}.`)
    }

    // Push tag idempotently with SSH -> HTTPS fallback & exponential backoff
    const originUrlRes = await runCommand('git', ['remote', 'get-url', 'origin'], { cwd, signal })
    const originUrl = originUrlRes.stdout.trim()
    const httpsFallbackUrl = project.githubActions.enableHttpsPushFallback
      ? sshToHttpsRemoteUrl(originUrl)
      : undefined

    const maxRetries = Math.max(1, project.githubActions.maxNetworkRetries)

    await retryWithBackoff(
      async (attempt) => {
        try {
          await runCommandOrThrow('git', ['push', 'origin', `refs/tags/${tag}`], {
            ...logOpts,
            timeoutMs: 30_000,
          })
        } catch (err) {
          if (httpsFallbackUrl && httpsFallbackUrl !== originUrl) {
            log('warn', `Origin push attempt ${attempt} failed; falling back to HTTPS remote ${httpsFallbackUrl}`)
            await runCommandOrThrow('git', ['push', httpsFallbackUrl, `refs/tags/${tag}`], {
              ...logOpts,
              timeoutMs: 30_000,
            })
            return
          }
          throw err
        }
      },
      {
        maxAttempts: maxRetries,
        baseDelayMs: 1500,
        signal,
        onRetry: (attempt, _err, delay) => {
          log('warn', `Tag push retry #${attempt} scheduled in ${delay}ms`)
        },
      },
    )

    return {
      summary: `Tagged "${tag}" at ${headSha.slice(0, 8)} and pushed to origin.`,
      metadata: { tag, commit: headSha },
    }
  }
}
