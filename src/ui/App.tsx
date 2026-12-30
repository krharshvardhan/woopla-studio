import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import type { ExecutionMode } from '../safety.js';
import type { ApprovalRequest } from '../tools.js';
import type { DiffLine } from './diff.js';

export type UiEntryKind = 'user' | 'assistant' | 'system' | 'tool';

export interface UiEntry {
  id: string;
  kind: UiEntryKind;
  text: string;
  detail?: string;
  ok?: boolean;
  denied?: boolean;
  diff?: DiffLine[];
}

export interface UiStats {
  modelLabel: string;
  mode: ExecutionMode;
  totalTokens: number;
  estimatedCostUsd: number;
  freeTier: boolean;
}

export interface TurnCallbacks {
  addEntry: (entry: Omit<UiEntry, 'id'>) => void;
  updateStats: (stats: UiStats) => void;
  requestApproval: (request: ApprovalRequest) => Promise<boolean>;
  requestExit: () => void;
}

export interface AppProps {
  version: string;
  cwd: string;
  initialStats: UiStats;
  agentsMdNote?: string;
  onSubmit: (input: string, callbacks: TurnCallbacks) => Promise<void>;
}

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (approved: boolean) => void;
}

function DiffView({ lines }: { lines: DiffLine[] }): React.ReactElement {
  return (
    <Box flexDirection="column" marginLeft={2} marginTop={0}>
      {lines.map((line, idx) => {
        if (line.kind === 'removed') {
          return (
            <Text key={idx} color="red">
              {`- ${line.text}`}
            </Text>
          );
        }
        if (line.kind === 'added') {
          return (
            <Text key={idx} color="green">
              {`+ ${line.text}`}
            </Text>
          );
        }
        return (
          <Text key={idx} dimColor>
            {`  ${line.text}`}
          </Text>
        );
      })}
    </Box>
  );
}

export function App({
  version,
  cwd,
  initialStats,
  agentsMdNote,
  onSubmit,
}: AppProps): React.ReactElement {
  const { exit } = useApp();
  const nextId = useRef(1);
  const [entries, setEntries] = useState<UiEntry[]>(() => {
    const initial: UiEntry[] = [];
    if (agentsMdNote) {
      initial.push({ id: 'init-agents', kind: 'system', text: agentsMdNote });
    }
    initial.push({
      id: 'init-help',
      kind: 'system',
      text: 'Commands: /models, /model <role> <provider>, /undo, /cost, /compact, /setup, /clear, exit  |  Ctrl+O toggles tool details',
    });
    return initial;
  });
  const [stats, setStats] = useState<UiStats>(initialStats);
  const [inputValue, setInputValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [pendingApproval, setPendingApproval] =
    useState<PendingApproval | null>(null);
  const approvalRef = useRef<PendingApproval | null>(null);

  useEffect(() => {
    approvalRef.current = pendingApproval;
  }, [pendingApproval]);

  const addEntry = useCallback((entry: Omit<UiEntry, 'id'>) => {
    const id = `e-${nextId.current}`;
    nextId.current += 1;
    setEntries((prev) => {
      const next = [...prev, { ...entry, id }];
      // Keep terminal view fast and bounded in very long sessions
      return next.length > 120 ? next.slice(-120) : next;
    });
  }, []);

  const requestApproval = useCallback(
    (request: ApprovalRequest): Promise<boolean> => {
      return new Promise((resolve) => {
        setPendingApproval({ request, resolve });
      });
    },
    [],
  );

  const requestExit = useCallback(() => {
    exit();
  }, [exit]);

  const submitInput = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        return;
      }

      if (trimmed === 'exit' || trimmed === 'quit' || trimmed === '/exit') {
        exit();
        return;
      }

      if (trimmed === '/clear') {
        setEntries([
          {
            id: `clr-${nextId.current++}`,
            kind: 'system',
            text: 'Conversation cleared.',
          },
        ]);
      } else {
        addEntry({ kind: 'user', text: trimmed });
      }

      setBusy(true);
      try {
        await onSubmit(trimmed, {
          addEntry,
          updateStats: setStats,
          requestApproval,
          requestExit,
        });
      } finally {
        setBusy(false);
      }
    },
    [addEntry, exit, onSubmit, requestApproval, requestExit],
  );

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      if (approvalRef.current) {
        const current = approvalRef.current;
        setPendingApproval(null);
        current.resolve(false);
      }
      exit();
      return;
    }

    if (key.ctrl && input === 'o') {
      setShowDetails((prev) => !prev);
      return;
    }

    // Handle active ask-mode y/n approval without flickering
    if (approvalRef.current) {
      const lower = input.toLowerCase();
      if (lower === 'y' || lower === 'n') {
        const current = approvalRef.current;
        setPendingApproval(null);
        current.resolve(lower === 'y');
      }
      return;
    }

    if (busy) {
      return;
    }

    if (key.return) {
      const current = inputValue;
      setInputValue('');
      void submitInput(current);
      return;
    }

    if (key.backspace || key.delete) {
      setInputValue((prev) => prev.slice(0, -1));
      return;
    }

    if (!key.ctrl && !key.meta && input) {
      setInputValue((prev) => prev + input);
    }
  });

  const costText = `$${stats.estimatedCostUsd.toFixed(4)}${stats.freeTier ? ' free' : ''}`;

  return (
    <Box flexDirection="column" paddingX={1}>
      {/* Compact Header */}
      <Box
        borderStyle="round"
        borderColor="cyan"
        paddingX={1}
        gap={2}
        flexWrap="wrap"
        justifyContent="space-between"
      >
        <Box gap={2} flexWrap="wrap">
          <Text bold color="cyan">
            {`Woopla Studio v${version}`}
          </Text>
          <Text>{`model: ${stats.modelLabel}`}</Text>
          <Text color={stats.mode === 'auto' ? 'yellow' : 'green'}>
            {`mode: ${stats.mode}`}
          </Text>
        </Box>
        <Box gap={2} flexShrink={0}>
          <Text dimColor>{`${stats.totalTokens.toLocaleString()} tok`}</Text>
          <Text color="green">{costText}</Text>
        </Box>
      </Box>

      <Box marginBottom={1}>
        <Text dimColor>{`cwd: ${cwd}`}</Text>
      </Box>

      {/* Message & Tool Transcript */}
      <Box flexDirection="column" gap={0}>
        {entries.map((entry) => {
          if (entry.kind === 'user') {
            return (
              <Box key={entry.id} marginTop={1}>
                <Text bold color="cyan">
                  {`❯ ${entry.text}`}
                </Text>
              </Box>
            );
          }

          if (entry.kind === 'assistant') {
            return (
              <Box key={entry.id} marginTop={1} marginLeft={2}>
                <Text>{entry.text}</Text>
              </Box>
            );
          }

          if (entry.kind === 'tool') {
            const dotColor = entry.denied
              ? 'yellow'
              : entry.ok === false
                ? 'red'
                : 'green';
            return (
              <Box key={entry.id} flexDirection="column" marginLeft={1}>
                <Box gap={1}>
                  <Text color={dotColor}>●</Text>
                  <Text bold>{entry.text}</Text>
                </Box>
                {showDetails && entry.detail ? (
                  <Box marginLeft={2}>
                    <Text dimColor>{entry.detail}</Text>
                  </Box>
                ) : null}
                {entry.diff && entry.diff.length > 0 ? (
                  <DiffView lines={entry.diff} />
                ) : null}
              </Box>
            );
          }

          // System / Failover / Notice
          const isWarn =
            entry.text.includes('[Failover]') ||
            entry.text.includes('[loop-breaker]') ||
            entry.text.includes('[error]');
          return (
            <Box key={entry.id} marginLeft={1}>
              <Text color={isWarn ? 'yellow' : undefined} dimColor={!isWarn}>
                {entry.text}
              </Text>
            </Box>
          );
        })}
      </Box>

      {/* Ask-Mode Approval Prompt */}
      {pendingApproval ? (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="yellow"
          paddingX={1}
          marginTop={1}
        >
          <Text bold color="yellow">
            {`Approve ${pendingApproval.request.toolName} -> ${pendingApproval.request.target}?`}
          </Text>
          {pendingApproval.request.diff &&
          pendingApproval.request.diff.length > 0 ? (
            <DiffView lines={pendingApproval.request.diff} />
          ) : (
            <Text dimColor>{`  ${pendingApproval.request.preview}`}</Text>
          )}
          <Box marginTop={0}>
            <Text bold>Press [y] to approve or [n] to deny</Text>
          </Box>
        </Box>
      ) : null}

      {/* Input Row */}
      <Box marginTop={1}>
        {busy && !pendingApproval ? (
          <Text color="cyan">Working…</Text>
        ) : pendingApproval ? (
          <Text dimColor>Waiting for approval…</Text>
        ) : (
          <Box>
            <Text bold color="green">
              {'woopla> '}
            </Text>
            <Text>{inputValue}</Text>
            <Text color="cyan">█</Text>
          </Box>
        )}
      </Box>
    </Box>
  );
}
