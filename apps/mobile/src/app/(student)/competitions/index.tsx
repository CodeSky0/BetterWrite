import {
  type CompetitionDetail,
  CompetitionStatus,
  CompetitionStatusLabels,
  EducationStageLabels,
} from '@betterwrite/shared';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Badge } from '../../../components/ui/Badge';
import { Button } from '../../../components/ui/Button';
import { Card } from '../../../components/ui/Card';
import { Empty } from '../../../components/ui/Empty';
import { Loading } from '../../../components/ui/Loading';
import { fetcher } from '../../../lib/api/fetcher';
import { useTheme } from '../../../theme/dark-mode';

const PAGE_SIZE = 10;

type StatusFilter = '' | 'published' | 'voting' | 'closed';
type StageFilter = '' | 'junior' | 'senior';

const statusOptions: Array<{ value: StatusFilter; label: string }> = [
  { value: '', label: '全部状态' },
  { value: 'published', label: CompetitionStatusLabels[CompetitionStatus.PUBLISHED] },
  { value: 'voting', label: CompetitionStatusLabels[CompetitionStatus.VOTING] },
  { value: 'closed', label: CompetitionStatusLabels[CompetitionStatus.CLOSED] },
];

const stageOptions: Array<{ value: StageFilter; label: string }> = [
  { value: '', label: '全部学段' },
  { value: 'junior', label: EducationStageLabels.junior },
  { value: 'senior', label: EducationStageLabels.senior },
];

function formatDateRange(startTime: string, endTime: string) {
  const start = new Date(startTime);
  const end = new Date(endTime);
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `${fmt(start)} 至 ${fmt(end)}`;
}

function getPhaseVariant(phase: string): 'success' | 'warning' | 'neutral' | 'secondary' {
  switch (phase) {
    case CompetitionStatus.PUBLISHED:
      return 'success';
    case CompetitionStatus.VOTING:
      return 'warning';
    case CompetitionStatus.CLOSED:
      return 'neutral';
    default:
      return 'secondary';
  }
}

export default function CompetitionsPage() {
  const { colors } = useTheme();
  const router = useRouter();

  const [competitions, setCompetitions] = useState<CompetitionDetail[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<StatusFilter>('');
  const [stage, setStage] = useState<StageFilter>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetcher
      .listCompetitions({
        status: status || undefined,
        stage: stage || undefined,
        page,
        pageSize: PAGE_SIZE,
      })
      .then((res) => {
        if (cancelled) return;
        if (res.success && res.data) {
          setCompetitions(res.data.list);
          setTotal(res.data.total);
        } else {
          setError(res.error ?? '获取竞赛列表失败');
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '获取竞赛列表失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [page, status, stage]);

  const toggleStatus = () => {
    const idx = statusOptions.findIndex((o) => o.value === status);
    const next = statusOptions[(idx + 1) % statusOptions.length];
    setStatus(next.value);
    setPage(1);
  };

  const toggleStage = () => {
    const idx = stageOptions.findIndex((o) => o.value === stage);
    const next = stageOptions[(idx + 1) % stageOptions.length];
    setStage(next.value);
    setPage(1);
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <ScrollView style={[styles.container, { backgroundColor: colors.bgPrimary }]}>
      <Text style={[styles.title, { color: colors.textPrimary }]}>写作竞赛</Text>
      <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
        参与竞赛、投票并查看排行榜
      </Text>

      <View style={styles.filters}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={styles.filterGroup}>
            <Button
              title={statusOptions.find((o) => o.value === status)?.label ?? '全部状态'}
              variant={status ? 'primary' : 'outline'}
              size="sm"
              onPress={toggleStatus}
              colors={colors}
            />
            <Button
              title={stageOptions.find((o) => o.value === stage)?.label ?? '全部学段'}
              variant={stage ? 'primary' : 'outline'}
              size="sm"
              onPress={toggleStage}
              colors={colors}
            />
          </View>
        </ScrollView>
      </View>

      {loading && <Loading colors={colors} />}
      {error ? <Text style={[styles.errorText, { color: colors.error }]}>{error}</Text> : null}

      {!loading && competitions.length === 0 && (
        <Empty title="暂无竞赛" description="当前筛选条件下没有符合条件的竞赛" colors={colors} />
      )}

      {competitions.map((c) => {
        const phase = c.status;
        return (
          <Card
            key={c.id}
            colors={colors}
            style={styles.competitionCard}
            onPress={() => router.push(`/(student)/competitions/${c.id}`)}
          >
            <View style={styles.cardHeader}>
              <Badge variant={getPhaseVariant(phase)} colors={colors}>
                {CompetitionStatusLabels[phase] ?? phase}
              </Badge>
              <Badge variant="outline" colors={colors}>
                {EducationStageLabels[c.stage] ?? c.stage}
              </Badge>
            </View>

            <Text style={[styles.competitionTitle, { color: colors.textPrimary }]}>{c.title}</Text>
            <Text style={[styles.schedule, { color: colors.textSecondary }]}>
              <Ionicons name="calendar-outline" size={14} color={colors.textSecondary} />{' '}
              {formatDateRange(c.startTime, c.endTime)}
            </Text>

            <View style={styles.meta}>
              <Text style={[styles.metaText, { color: colors.textTertiary }]}>
                <Ionicons name="document-text-outline" size={14} color={colors.textTertiary} /> 投稿{' '}
                {c.submissionCount}
              </Text>
              <Text style={[styles.linkText, { color: colors.accent }]}>查看详情</Text>
            </View>
          </Card>
        );
      })}

      {totalPages > 1 && (
        <View style={styles.pagination}>
          <Button
            title="上一页"
            variant="outline"
            size="sm"
            onPress={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page <= 1}
            colors={colors}
          />
          <Text style={[styles.pageInfo, { color: colors.textSecondary }]}>
            {page} / {totalPages}
          </Text>
          <Button
            title="下一页"
            variant="outline"
            size="sm"
            onPress={() => setPage((p) => Math.min(totalPages, p + 1))}
            disabled={page >= totalPages}
            colors={colors}
          />
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    padding: 16,
  },
  title: {
    fontSize: 24,
    fontWeight: '700',
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 14,
    marginBottom: 16,
  },
  filters: {
    marginBottom: 12,
  },
  filterGroup: {
    flexDirection: 'row',
    gap: 8,
  },
  errorText: {
    fontSize: 14,
    marginBottom: 12,
  },
  competitionCard: {
    marginBottom: 12,
    gap: 10,
  },
  cardHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  competitionTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  schedule: {
    fontSize: 13,
  },
  meta: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  metaText: {
    fontSize: 13,
  },
  linkText: {
    fontSize: 13,
    fontWeight: '600',
  },
  pagination: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 8,
    marginBottom: 32,
  },
  pageInfo: {
    fontSize: 14,
  },
});
