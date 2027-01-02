type BenchmarkDirection = 'lower-is-better' | 'higher-is-better';
type BenchmarkVerdict = 'improved' | 'inconclusive' | 'regressed';

type SampleSummary = {
  samples: number[];
  count: number;
  min: number;
  max: number;
  mean: number;
  median: number;
};

type ComparisonInput = {
  baselineSamples?: number[];
  ceiling?: unknown;
  direction?: unknown;
};

type ComparisonReport = {
  direction?: BenchmarkDirection;
  baseline?: SampleSummary;
  verdict?: BenchmarkVerdict;
  ceiling?: number;
  ceilingGapRatio?: number;
};

type BenchmarkComparison =
  | { status: 'blocked'; summary: string; evidence: string[] }
  | { status: 'compared'; report: ComparisonReport; evidence: string[] };

const DIRECTIONS: readonly BenchmarkDirection[] = [
  'lower-is-better',
  'higher-is-better',
];

export function summarizeSamples(samples: number[]): SampleSummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    samples,
    count: samples.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    median:
      sorted.length % 2 === 0
        ? (sorted[middle - 1] + sorted[middle]) / 2
        : sorted[middle],
  };
}

export function compareBenchmark(
  candidate: SampleSummary,
  input: ComparisonInput,
): BenchmarkComparison {
  const direction = parseDirection(input);
  if (direction === undefined) {
    return { status: 'compared', report: {}, evidence: [] };
  }
  const report: ComparisonReport = { direction };
  const evidence = [`direction=${direction}`];
  if (input.baselineSamples !== undefined) {
    if (input.baselineSamples.length < 2) {
      return {
        status: 'blocked',
        summary: 'At least two baseline samples are required.',
        evidence: [`baselineSamples=${input.baselineSamples.length}`],
      };
    }
    report.baseline = summarizeSamples(input.baselineSamples);
    report.verdict = rangeVerdict(report.baseline, candidate, direction);
    evidence.push(`verdict=${report.verdict}`);
  }
  if (input.ceiling !== undefined) {
    const ceiling = positiveNumber(input.ceiling, 'ceiling');
    const gapRatio = ceilingGapRatio(candidate, ceiling, direction);
    if (gapRatio === undefined) {
      return {
        status: 'blocked',
        summary:
          'A candidate sample beats the stated ceiling; the ceiling calculation or the measurement is wrong.',
        evidence: [`ceiling=${ceiling}`, `best=${bestSample(candidate, direction)}`],
      };
    }
    report.ceiling = ceiling;
    report.ceilingGapRatio = gapRatio;
    evidence.push(`ceilingGapRatio=${gapRatio}`);
  }
  return { status: 'compared', report, evidence };
}

function parseDirection(input: ComparisonInput): BenchmarkDirection | undefined {
  const compares =
    input.baselineSamples !== undefined || input.ceiling !== undefined;
  if (input.direction === undefined) {
    if (!compares) return undefined;
    throw new Error(
      'direction is required when baselineSamples or ceiling is supplied',
    );
  }
  const direction = DIRECTIONS.find((value) => value === input.direction);
  if (direction === undefined) {
    throw new Error(`direction must be one of: ${DIRECTIONS.join(', ')}`);
  }
  return direction;
}

function positiveNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${field} must be a positive finite number`);
  }
  return value;
}

// A gain counts only when every candidate sample beats every baseline sample:
// overlapping ranges cannot separate the change from run-to-run variation.
function rangeVerdict(
  baseline: SampleSummary,
  candidate: SampleSummary,
  direction: BenchmarkDirection,
): BenchmarkVerdict {
  const candidateAbove = candidate.min > baseline.max;
  const candidateBelow = candidate.max < baseline.min;
  if (!candidateAbove && !candidateBelow) return 'inconclusive';
  const higherIsBetter = direction === 'higher-is-better';
  return candidateAbove === higherIsBetter ? 'improved' : 'regressed';
}

function bestSample(
  candidate: SampleSummary,
  direction: BenchmarkDirection,
): number {
  return direction === 'lower-is-better' ? candidate.min : candidate.max;
}

// The ceiling is the best value the workload can reach. The ratio is 1 at the
// ceiling and grows with distance from it; undefined means a sample beat it.
function ceilingGapRatio(
  candidate: SampleSummary,
  ceiling: number,
  direction: BenchmarkDirection,
): number | undefined {
  if (candidate.min <= 0) {
    throw new Error('samples must be positive when ceiling is supplied');
  }
  if (direction === 'lower-is-better') {
    return candidate.min < ceiling ? undefined : candidate.median / ceiling;
  }
  return candidate.max > ceiling ? undefined : ceiling / candidate.median;
}
