import {
  type CompetitionDetail,
  type CompetitionLeaderboard,
  CompetitionStatus,
  CompetitionStatusLabels,
  type CompetitionSubmission,
  CompetitionSubmissionStatusLabels,
  EducationStageLabels,
  TopicTypeLabels,
  countWords,
} from '@betterwrite/shared';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Badge } from '../../../components/ui/Badge';
import { Button } from '../../../components/ui/Button';
import { Card } from '../../../components/ui/Card';
import { Empty } from '../../../components/ui/Empty';
import { Loading } from '../../../components/ui/Loading';
import { fetcher } from '../../../lib/api/fetcher';
import { useAuth } from '../../../lib/auth/store';
import { useTheme } from '../../../theme/dark-mode';

function formatDateTime(iso: string) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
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

export default function CompetitionDetailPage() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { colors } = useTheme();
  const currentUser = useAuth((s) => s.user);

  const [competition, setCompetition] = useState<
    | (CompetitionDetail & {
        phase: CompetitionDetail['status'];
        submissionCount: number;
        currentUserSubmission: CompetitionSubmission | null;
      })
    | null
  >(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [leaderboard, setLeaderboard] = useState<CompetitionLeaderboard | null>(null);
  const [leaderboardLoading, setLeaderboardLoading] = useState(false);
  const [leaderboardError, setLeaderboardError] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const [votingIds, setVotingIds] = useState<Set<string>>(new Set());
  const [votedIds, setVotedIds] = useState<Set<string>>(new Set());

  const wordCount = useMemo(() => countWords(content), [content]);

  const loadCompetition = useCallback(() => {
    setLoading(true);
    setError(null);
    fetcher
      .getCompetition(id)
      .then((res) => {
        if (res.success && res.data) {
          setCompetition(res.data);
        } else {
          setError(res.error ?? '获取竞赛详情失败');
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : '获取竞赛详情失败'))
      .finally(() => setLoading(false));
  }, [id]);

  const loadLeaderboard = useCallback(() => {
    setLeaderboardLoading(true);
    setLeaderboardError(null);
    fetcher
      .getCompetitionLeaderboard(id)
      .then((res) => {
        if (res.success && res.data) {
          setLeaderboard(res.data);
        } else {
          setLeaderboardError(res.error ?? '获取排行榜失败');
        }
      })
      .catch((err) => setLeaderboardError(err instanceof Error ? err.message : '获取排行榜失败'))
      .finally(() => setLeaderboardLoading(false));
  }, [id]);

  useEffect(() => {
    loadCompetition();
  }, [loadCompetition]);

  useEffect(() => {
    if (!competition) return;
    if (
      competition.phase === CompetitionStatus.VOTING ||
      competition.phase === CompetitionStatus.CLOSED
    ) {
      loadLeaderboard();
    }
  }, [competition, loadLeaderboard]);

  const handleSubmit = async () => {
    setSubmitError(null);
    if (!title.trim()) {
      setSubmitError('请输入作品标题');
      return;
    }
    if (!content.trim()) {
      setSubmitError('请输入作品内容');
      return;
    }
    if (competition?.wordLimitMin && wordCount < competition.wordLimitMin) {
      setSubmitError(`字数不足，最少 ${competition.wordLimitMin} 词`);
      return;
    }
    if (competition?.wordLimitMax && wordCount > competition.wordLimitMax) {
      setSubmitError(`字数超限，最多 ${competition.wordLimitMax} 词`);
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await fetcher.submitCompetition(id, {
        title: title.trim(),
        content: content.trim(),
      });
      if (res.success && res.data) {
        const submission = res.data;
        setCompetition((prev) => (prev ? { ...prev, currentUserSubmission: submission } : prev));
        setTitle('');
        setContent('');
      } else {
        setSubmitError(res.error ?? '提交失败');
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '提交失败');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVote = async (submissionId: string) => {
    if (votingIds.has(submissionId) || votedIds.has(submissionId)) return;
    setVotingIds((prev) => new Set(prev).add(submissionId));
    try {
      const res = await fetcher.voteCompetition(id, { submissionId });
      if (res.success && res.data) {
        const voteCount = res.data.votes;
        setVotedIds((prev) => new Set(prev).add(submissionId));
        setLeaderboard((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            entries: prev.entries.map((e) =>
              e.submissionId === submissionId ? { ...e, votes: voteCount } : e,
            ),
          };
        });
      }
    } catch (err) {
      setLeaderboardError(err instanceof Error ? err.message : '投票失败');
    } finally {
      setVotingIds((prev) => {
        const next = new Set(prev);
        next.delete(submissionId);
        return next;
      });
    }
  };

  if (loading) return <Loading fullScreen colors={colors} />;
  if (error || !competition) {
    return (
      <View
        style={[styles.container, styles.centerContainer, { backgroundColor: colors.bgPrimary }]}
      >
        <Text style={[styles.errorTitle, { color: colors.error }]}>加载失败</Text>
        <Text style={[styles.errorDetail, { color: colors.textSecondary }]}>
          {error ?? '竞赛不存在'}
        </Text>
        <View style={styles.errorActions}>
          <Button title="重试" onPress={loadCompetition} colors={colors} />
          <Button title="返回" variant="outline" onPress={() => router.back()} colors={colors} />
        </View>
      </View>
    );
  }

  const phase = competition.phase;
  const hasSubmitted = !!competition.currentUserSubmission;
  const showSubmissionForm = phase === CompetitionStatus.PUBLISHED && !hasSubmitted;
  const showLeaderboard = phase === CompetitionStatus.VOTING || phase === CompetitionStatus.CLOSED;

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={[styles.container, { backgroundColor: colors.bgPrimary }]}
    >
      <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
        <View style={styles.header}>
          <View style={styles.badgeRow}>
            <Badge variant={getPhaseVariant(phase)} colors={colors}>
              {CompetitionStatusLabels[phase] ?? phase}
            </Badge>
            <Badge variant="outline" colors={colors}>
              {EducationStageLabels[competition.stage] ?? competition.stage}
            </Badge>
            {competition.topicType ? (
              <Badge variant="secondary" colors={colors}>
                {TopicTypeLabels[competition.topicType as keyof typeof TopicTypeLabels] ??
                  competition.topicType}
              </Badge>
            ) : null}
          </View>
          <Text style={[styles.title, { color: colors.textPrimary }]}>{competition.title}</Text>
          <Text style={[styles.requirements, { color: colors.textSecondary }]}>
            {competition.requirements}
          </Text>
        </View>

        <Card colors={colors} style={styles.infoCard}>
          <View style={styles.infoRow}>
            <Ionicons name="time-outline" size={16} color={colors.textSecondary} />
            <Text style={[styles.infoText, { color: colors.textSecondary }]}>
              投稿时间：{formatDateTime(competition.startTime)} -{' '}
              {formatDateTime(competition.endTime)}
            </Text>
          </View>
          <View style={styles.infoRow}>
            <Ionicons name="checkbox-outline" size={16} color={colors.textSecondary} />
            <Text style={[styles.infoText, { color: colors.textSecondary }]}>
              投票时间：{formatDateTime(competition.votingStartTime)} -{' '}
              {formatDateTime(competition.votingEndTime)}
            </Text>
          </View>
          <View style={styles.infoRow}>
            <Ionicons name="document-text-outline" size={16} color={colors.textSecondary} />
            <Text style={[styles.infoText, { color: colors.textSecondary }]}>
              字数限制：{competition.wordLimitMin}-{competition.wordLimitMax} 词
            </Text>
          </View>
          <View style={styles.infoRow}>
            <Ionicons name="people-outline" size={16} color={colors.textSecondary} />
            <Text style={[styles.infoText, { color: colors.textSecondary }]}>
              已投稿：{competition.submissionCount} 人
            </Text>
          </View>
        </Card>

        {showSubmissionForm && (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>提交作品</Text>
            <Card colors={colors} style={styles.formCard}>
              <Text style={[styles.label, { color: colors.textSecondary }]}>作品标题</Text>
              <TextInput
                value={title}
                onChangeText={setTitle}
                placeholder="请输入标题"
                placeholderTextColor={colors.textTertiary}
                style={[
                  styles.titleInput,
                  { color: colors.textPrimary, backgroundColor: colors.bgElevated },
                ]}
                maxLength={200}
              />

              <Text style={[styles.label, { color: colors.textSecondary }]}>作品内容</Text>
              <TextInput
                value={content}
                onChangeText={setContent}
                placeholder="在此输入你的英语作文..."
                placeholderTextColor={colors.textTertiary}
                multiline
                textAlignVertical="top"
                style={[
                  styles.contentInput,
                  { color: colors.textPrimary, backgroundColor: colors.bgElevated },
                ]}
                spellCheck={false}
                autoCapitalize="none"
              />

              <View style={styles.wordCountRow}>
                <Text style={[styles.wordCount, { color: colors.textSecondary }]}>
                  {wordCount} 词
                </Text>
                <Text style={[styles.wordCountHint, { color: colors.textTertiary }]}>
                  建议 {competition.wordLimitMin}-{competition.wordLimitMax} 词
                </Text>
              </View>
            </Card>

            {submitError ? (
              <Text style={[styles.errorText, { color: colors.error }]}>{submitError}</Text>
            ) : null}

            <Button
              title={isSubmitting ? '提交中...' : '提交作品'}
              onPress={handleSubmit}
              loading={isSubmitting}
              disabled={isSubmitting || !title.trim() || !content.trim()}
              colors={colors}
            />
          </View>
        )}

        {hasSubmitted && competition.currentUserSubmission && (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>我的作品</Text>
            <Card colors={colors} style={styles.submissionCard}>
              <Text style={[styles.submissionTitle, { color: colors.textPrimary }]}>
                {competition.currentUserSubmission.title ?? '未命名作品'}
              </Text>
              <Text style={[styles.submissionMeta, { color: colors.textSecondary }]}>
                {competition.currentUserSubmission.wordCount} 词 · 投稿于{' '}
                {formatDateTime(competition.currentUserSubmission.submittedAt)}
              </Text>
              <Text style={[styles.submissionContent, { color: colors.textPrimary }]}>
                {competition.currentUserSubmission.content}
              </Text>
              <View style={styles.submissionFooter}>
                <Badge variant="outline" colors={colors}>
                  {CompetitionSubmissionStatusLabels[competition.currentUserSubmission.status] ??
                    competition.currentUserSubmission.status}
                </Badge>
                {competition.currentUserSubmission.score !== null && (
                  <Text style={[styles.scoreText, { color: colors.accent }]}>
                    得分 {competition.currentUserSubmission.score}
                  </Text>
                )}
              </View>
            </Card>
          </View>
        )}

        {showLeaderboard && (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>排行榜</Text>
            {leaderboardLoading && <Loading colors={colors} />}
            {leaderboardError ? (
              <Text style={[styles.errorText, { color: colors.error }]}>{leaderboardError}</Text>
            ) : null}
            {!leaderboardLoading && leaderboard && leaderboard.entries.length === 0 && (
              <Empty
                title="暂无排行数据"
                description="投票阶段结束后将公布排行榜"
                colors={colors}
              />
            )}
            {!leaderboardLoading &&
              leaderboard?.entries.map((entry) => {
                const isOwn = entry.studentId === currentUser?.id;
                const hasVoted = votedIds.has(entry.submissionId);
                const isVoting = votingIds.has(entry.submissionId);
                return (
                  <Card key={entry.submissionId} colors={colors} style={styles.entryCard}>
                    <View style={styles.entryHeader}>
                      <View style={styles.rankBox}>
                        <Text style={[styles.rankText, { color: colors.textPrimary }]}>
                          #{entry.rank}
                        </Text>
                      </View>
                      <View style={styles.entryInfo}>
                        <Text style={[styles.entryTitle, { color: colors.textPrimary }]}>
                          {entry.title ?? '未命名作品'}
                        </Text>
                        <Text style={[styles.entryAuthor, { color: colors.textSecondary }]}>
                          {entry.studentName} · {entry.wordCount} 词
                        </Text>
                      </View>
                      <View style={styles.voteBox}>
                        <Ionicons name="heart" size={16} color={colors.error} />
                        <Text style={[styles.voteCount, { color: colors.textPrimary }]}>
                          {entry.votes}
                        </Text>
                      </View>
                    </View>
                    {phase === CompetitionStatus.VOTING && (
                      <Button
                        title={hasVoted ? '已投票' : isOwn ? '自己的作品' : '投票'}
                        variant={hasVoted ? 'secondary' : 'primary'}
                        size="sm"
                        onPress={() => handleVote(entry.submissionId)}
                        loading={isVoting}
                        disabled={isVoting || hasVoted || isOwn}
                        colors={colors}
                      />
                    )}
                  </Card>
                );
              })}
          </View>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    gap: 16,
    paddingBottom: 32,
  },
  centerContainer: {
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
    gap: 12,
  },
  header: {
    gap: 10,
  },
  badgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
  },
  requirements: {
    fontSize: 14,
    lineHeight: 20,
  },
  infoCard: {
    gap: 10,
  },
  infoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  infoText: {
    fontSize: 13,
    flex: 1,
  },
  section: {
    gap: 12,
  },
  sectionTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  formCard: {
    gap: 12,
  },
  label: {
    fontSize: 13,
    fontWeight: '500',
  },
  titleInput: {
    height: 48,
    borderRadius: 8,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  contentInput: {
    minHeight: 200,
    borderRadius: 8,
    padding: 12,
    fontSize: 15,
    lineHeight: 22,
  },
  wordCountRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  wordCount: {
    fontSize: 14,
    fontWeight: '600',
  },
  wordCountHint: {
    fontSize: 13,
  },
  errorText: {
    fontSize: 13,
    textAlign: 'center',
  },
  submissionCard: {
    gap: 10,
  },
  submissionTitle: {
    fontSize: 16,
    fontWeight: '600',
  },
  submissionMeta: {
    fontSize: 13,
  },
  submissionContent: {
    fontSize: 14,
    lineHeight: 20,
  },
  submissionFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  scoreText: {
    fontSize: 14,
    fontWeight: '600',
  },
  entryCard: {
    gap: 10,
  },
  entryHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  rankBox: {
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: 'center',
    alignItems: 'center',
  },
  rankText: {
    fontSize: 15,
    fontWeight: '700',
  },
  entryInfo: {
    flex: 1,
  },
  entryTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  entryAuthor: {
    fontSize: 13,
  },
  voteBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  voteCount: {
    fontSize: 14,
    fontWeight: '600',
  },
  errorTitle: {
    fontSize: 18,
    fontWeight: '600',
  },
  errorDetail: {
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
  },
  errorActions: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 8,
  },
});
