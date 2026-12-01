const CWD_MARKER_PREFIX = '\u001b]1337;CurrentDir='
const CWD_MARKER_SUFFIX = '\u0007'
export const CODEX_COMMAND_MARKER = '\u001b]1337;SetUserVar=AtlasCodex=MQ==\u0007'
export const CLAUDE_COMMAND_MARKER = '\u001b]1337;SetUserVar=AtlasClaude=MQ==\u0007'
const CWD_MARKER_REGEX = /\u001b]1337;CurrentDir=([A-Za-z0-9+/=]+)\u0007/g

export function codexTerminalArgs(useWin32Input: boolean): string[] {
  const args = ['-c', 'tui.alternate_screen=never']
  if (useWin32Input) args.push('-c', 'disable_paste_burst=true')
  return args
}

export function encodeCwdMarker(cwd: string): string {
  return `${CWD_MARKER_PREFIX}${Buffer.from(cwd, 'utf8').toString('base64')}${CWD_MARKER_SUFFIX}`
}

export function extractCwdMarkers(data: string, newDataStart = 0): string[] {
  const markers: string[] = []
  CWD_MARKER_REGEX.lastIndex = 0

  for (const match of data.matchAll(CWD_MARKER_REGEX)) {
    if (match.index + match[0].length <= newDataStart) continue
    try {
      markers.push(Buffer.from(match[1], 'base64').toString('utf8'))
    } catch {
      // Ignore malformed marker payloads.
    }
  }

  return markers
}

export function lastCwdMarkerEnd(data: string, newDataStart = 0): number {
  let end = 0
  CWD_MARKER_REGEX.lastIndex = 0

  for (const match of data.matchAll(CWD_MARKER_REGEX)) {
    const matchEnd = match.index + match[0].length
    if (matchEnd > newDataStart) end = matchEnd
  }

  return end
}

export function buildPowerShellBootstrapScript(useWin32Input = false): string {
  const codexArgs = codexTerminalArgs(useWin32Input)
  const codexArgsInline = codexArgs.join(' ')
  const codexArgsLiteral = codexArgs.map((arg) => `'${arg}'`).join(', ')
  return [
    '$__atlasSetPSReadLineKeyHandler = Get-Command Set-PSReadLineKeyHandler -ErrorAction SilentlyContinue',
    'if ($__atlasSetPSReadLineKeyHandler) {',
    '  try {',
    '    Import-Module PSReadLine -ErrorAction Stop',
    // PSReadLine owns history recall and editing. Only report the executable
    // it actually accepted, without putting command arguments in an OSC.
    '    $__atlasReadLine = (Get-Command PSConsoleHostReadLine).ScriptBlock',
    '    if ($env:OS -eq "Windows_NT" -and $__atlasReadLine) {',
    '      $global:__atlasCodexArgs = @()',
    '      $global:__atlasCodexPattern = "(?:^|[\\\\/])codex(?:\\.(?:exe|cmd|ps1|bat))?$"',
    '      $global:__atlasClaudePattern = "(?:^|[\\\\/])claude(?:\\.(?:exe|cmd|ps1|bat))?$"',
    '      $global:__atlasAgentKind = {',
    '        param($target)',
    '        $resolved = $null',
    '        if ($target -is [string]) {',
    '          $resolved = $target',
    '          if ($resolved -notmatch $global:__atlasCodexPattern -and $resolved -notmatch $global:__atlasClaudePattern) {',
    '            $alias = Get-Alias -Name $resolved -ErrorAction SilentlyContinue',
    '            if ($alias) {',
    '              $resolved = if ($alias.ResolvedCommand) { if ($alias.ResolvedCommand.Source) { $alias.ResolvedCommand.Source } else { $alias.ResolvedCommand.Name } } else { $alias.Definition }',
    '            }',
    '          }',
    '        } elseif ($target -is [System.Management.Automation.AliasInfo]) {',
    '          $resolved = if ($target.ResolvedCommand) { if ($target.ResolvedCommand.Source) { $target.ResolvedCommand.Source } else { $target.ResolvedCommand.Name } } else { $target.Definition }',
    '        } elseif ($target -is [System.Management.Automation.CommandInfo]) {',
    '          $resolved = if ($target.Source) { $target.Source } else { $target.Name }',
    '        }',
    '        if ($resolved -and $resolved -match $global:__atlasCodexPattern) { return "codex" }',
    '        if ($resolved -and $resolved -match $global:__atlasClaudePattern) { return "claude" }',
    '        $null',
    '      }',
    '      $global:__atlasResolveAgent = {',
    '        param($target)',
    '        $global:__atlasCodexArgs = @()',
    '        $kind = & $global:__atlasAgentKind $target',
    '        if ($kind -eq "codex") {',
    `          $global:__atlasCodexArgs = @(${codexArgsLiteral})`,
    `          [Console]::Write("${CODEX_COMMAND_MARKER}")`,
    '        } elseif ($kind -eq "claude") {',
    `          [Console]::Write("${CLAUDE_COMMAND_MARKER}")`,
    '        }',
    '        $target',
    '      }',
    '      function global:PSConsoleHostReadLine {',
    '        $line = & $__atlasReadLine',
    '        $shouldInspect = $line -match "codex|claude|&"',
    '        if (-not $shouldInspect -and $line -match "^\\s*([^\\s;&|]+)") {',
    '          $alias = Get-Alias -Name $Matches[1] -ErrorAction SilentlyContinue',
    '          if ($alias) { $shouldInspect = [bool](& $global:__atlasAgentKind $alias) }',
    '        }',
    '        if ($shouldInspect) {',
    '          $parseErrors = $null',
    '          $ast = [System.Management.Automation.Language.Parser]::ParseInput($line, [ref]$null, [ref]$parseErrors)',
    '          if (-not $parseErrors.Count) {',
    '            $commands = @($ast.FindAll({',
    '              param($node)',
    '              if ($node -isnot [System.Management.Automation.Language.CommandAst]) { return $false }',
    '              $container = if ($node.Parent) { $node.Parent.Parent } else { $null }',
    '              if ($container -ne $ast.EndBlock -and $container -isnot [System.Management.Automation.Language.StatementBlockAst]) { return $false }',
    '              $name = $node.GetCommandName()',
    '              if ($name) { return [bool](& $global:__atlasAgentKind $name) }',
    '              $node.InvocationOperator -eq [System.Management.Automation.Language.TokenKind]::Ampersand -and',
    '                $node.CommandElements[0] -isnot [System.Management.Automation.Language.ScriptBlockExpressionAst]',
    '            }, $false))',
    '            if ($commands.Count) {',
    '              $staticAgentMarker = $null',
    // The accepted command includes recalled/edited input. Insert after the
    // executable so quoted paths and the precedence of explicit -c flags survive.
    '              for ($i = $commands.Count - 1; $i -ge 0; $i--) {',
    '                $el0 = $commands[$i].CommandElements[0]',
    '                $name = $commands[$i].GetCommandName()',
    '                if ($name) {',
    '                  $kind = & $global:__atlasAgentKind $name',
    '                  if ($kind -eq "codex") {',
    `                    $line = $line.Insert($el0.Extent.EndOffset, ' ${codexArgsInline}')`,
    '                  }',
    '                  if ($kind) { $staticAgentMarker = $kind }',
    '                } else {',
    '                  $start = $el0.Extent.StartOffset',
    '                  $length = $el0.Extent.EndOffset - $start',
    '                  $expr = $line.Substring($start, $length)',
    `                  $line = $line.Remove($start, $length).Insert($start, '(& $global:__atlasResolveAgent (' + $expr + ')) @global:__atlasCodexArgs')`,
    '                }',
    '              }',
    `              if ($staticAgentMarker -eq "codex") { [Console]::Write("${CODEX_COMMAND_MARKER}") }`,
    `              elseif ($staticAgentMarker -eq "claude") { [Console]::Write("${CLAUDE_COMMAND_MARKER}") }`,
    '            }',
    '          }',
    '        }',
    '        $line',
    '      }',
    '    }',
    '    Set-PSReadLineKeyHandler -Key UpArrow -ScriptBlock {',
    '      param($key, $arg)',
    '      $line = $null',
    '      $cursor = 0',
    '      [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref] $line, [ref] $cursor)',
    '      [Microsoft.PowerShell.PSConsoleReadLine]::PreviousLine($key, $arg)',
    '      $nextLine = $null',
    '      $nextCursor = 0',
    '      [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref] $nextLine, [ref] $nextCursor)',
    '      if ($nextLine -eq $line -and $nextCursor -eq $cursor) {',
    '        [Microsoft.PowerShell.PSConsoleReadLine]::PreviousHistory($key, $arg)',
    '      }',
    '    }',
    '    Set-PSReadLineKeyHandler -Key DownArrow -ScriptBlock {',
    '      param($key, $arg)',
    '      $line = $null',
    '      $cursor = 0',
    '      [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref] $line, [ref] $cursor)',
    '      [Microsoft.PowerShell.PSConsoleReadLine]::NextLine($key, $arg)',
    '      $nextLine = $null',
    '      $nextCursor = 0',
    '      [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref] $nextLine, [ref] $nextCursor)',
    '      if ($nextLine -eq $line -and $nextCursor -eq $cursor) {',
    '        [Microsoft.PowerShell.PSConsoleReadLine]::NextHistory($key, $arg)',
    '      }',
    '    }',
    '  } catch {',
    '    # Keep terminal startup working if PSReadLine is unavailable or older than expected.',
    '  }',
    '}',
    '$__atlasOriginalPrompt = (Get-Command prompt).ScriptBlock',
    'function prompt {',
    '  $cwd = (Get-Location).Path',
    '  $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cwd))',
    `  [Console]::Write("${CWD_MARKER_PREFIX}$encoded${CWD_MARKER_SUFFIX}")`,
    '  & $__atlasOriginalPrompt',
    '}'
  ].join('\n')
}
