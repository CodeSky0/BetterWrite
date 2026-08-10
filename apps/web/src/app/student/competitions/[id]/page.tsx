'use client';

import { DashboardLayout } from '@/components/layout/dashboard-layout';
import { RoleGuard } from '@/components/layout/role-guard';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { fetcher } from '@/lib/api/fetcher';
import { useAuth } from '@/lib/auth-store';
import {
  type CompetitionDetail,
  type CompetitionLeaderboard,
  CompetitionStatus,
  CompetitionStatusLabels,
  type CompetitionSubmission,
  CompetitionSubmissionStatusLabels,
  EducationStageLabels,
  TopicTypeLabels,
  UserRole,
  countWords,
} from '@betterwrite/shared';
import { ArrowLeft, BarChart3, RefreshCw, Send, ThumbsUp } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';

export default function StudentCompetitionDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const { user } = useAuth();

  const [competition, setCompetition] = useState<
    | (CompetitionDetail & {
        phase: CompetitionDetail['status'];
        submissionCount: number;
        currentUserSubmission: CompetitionSubmission | null;
      })
    | null
  >(null);
  const [leaderboard, setLeaderboard] = useState<CompetitionLeaderboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [votingId, setVotingId] = useState<string | null>(null);

  const loadDetail = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetcher
      .getCompetition(id)
      .then((res) => {
        if (cancelled) return;
        if (res.success && res.data) {
          setCompetition(res.data);
        } else {
          setError(res.error ?? '获取竞赛详情失败');
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '获取竞赛详情失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  const loadLeaderboard = useCallback(() => {
    fetcher
      .getCompetitionLeaderboard(id)
      .then((res) => {
        if (res.success && res.data) {
          setLeaderboard(res.data);
        }
      })
      .catch(() => {
        // 排行榜非关键，失败可忽略
      });
  }, [id]);

  useEffect(() => {
    const cancel = loadDetail();
    loadLeaderboard();
    return cancel;
  }, [loadDetail, loadLeaderboard]);

  const handleSubmit = async () => {
    if (!title.trim() || !content.trim()) return;
    setSubmitting(true);
    try {
      const res = await fetcher.submitCompetition(id, {
        title: title.trim(),
        content: content.trim(),
      });
      if (res.success && res.data) {
        setCompetition((prev) =>
          prev ? { ...prev, currentUserSubmission: res.data as CompetitionSubmission } : prev,
        );
        setTitle('');
        setContent('');
      } else {
        setError(res.error ?? '提交失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleVote = async (submissionId: string) => {
    setVotingId(submissionId);
    try {
      const res = await fetcher.voteCompetition(id, submissionId);
      if (res.success && res.data) {
        const votes = res.data.votes;
        setLeaderboard((prev) =>
          prev
            ? {
                ...prev,
                entries: prev.entries.map((e) =>
                  e.submissionId === submissionId ? { ...e, votes } : e,
                ),
              }
            : prev,
        );
      } else {
        setError(res.error ?? '投票失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '投票失败');
    } finally {
      setVotingId(null);
    }
  };

  const getStatusBadgeVariant = (phase: string) => {
    switch (phase) {
      case CompetitionStatus.PUBLISHED:
        return 'default';
      case CompetitionStatus.VOTING:
        return 'secondary';
      case CompetitionStatus.CLOSED:
        return 'outline';
      default:
        return 'outline';
    }
  };

  const phase = competition?.phase ?? competition?.status;
  const currentUserId = user?.id;

  return (
    <RoleGuard allowedRoles={[UserRole.STUDENT]}>
      <DashboardLayout>
        <div className="max-w-4xl mx-auto space-y-6">
          <div className="flex items-center gap-2">
            <Link href="/student/competitions">
              <Button variant="ghost" size="sm">
                <ArrowLeft className="w-4 h-4 mr-1" />
                返回列表
              </Button>
            </Link>
          </div>

          {loading ? (
            <p className="text-neutral-8">加载中...</p>
          ) : error && !competition ? (
            <p className="text-error">{error}</p>
          ) : competition ? (
            <>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2 mb-2">
                    {phase && (
                      <Badge variant={getStatusBadgeVariant(phase)}>
                        {CompetitionStatusLabels[phase as keyof typeof CompetitionStatusLabels] ??
                          phase}
                      </Badge>
                    )}
                    <Badge variant="outline">
                      {EducationStageLabels[competition.stage] ?? competition.stage}
                    </Badge>
                    {competition.topicType && (
                      <Badge variant="outline">
                        {TopicTypeLabels[competition.topicType as keyof typeof TopicTypeLabels] ??
                          competition.topicType}
                      </Badge>
                    )}
                    {competition.currentUserSubmission && (
                      <Badge variant="secondary">
                        {
                          CompetitionSubmissionStatusLabels[
                            competition.currentUserSubmission.status
                          ]
                        }
                      </Badge>
                    )}
                  </div>
                  <h1 className="text-title-24 font-serif font-medium text-neutral-10">
                    {competition.title}
                  </h1>
                </div>
                <Link href={`/student/competitions/${id}/leaderboard`}>
                  <Button variant="outline" size="sm">
                    <BarChart3 className="w-4 h-4 mr-2" />
                    排行榜
                  </Button>
                </Link>
              </div>

              <Card>
                <CardHeader>
                  <CardTitle className="text-title-20">竞赛说明</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {competition.description && (
                    <p className="text-copy-16 text-neutral-10 leading-relaxed">
                      {competition.description}
                    </p>
                  )}
                  <p className="text-copy-16 text-neutral-10 leading-relaxed whitespace-pre-wrap font-serif">
                    {competition.requirements}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-copy-14 text-neutral-8">
                    <div>
                      <span className="text-neutral-7">字数限制：</span>
                      {competition.wordLimitMin}-{competition.wordLimitMax} 词
                    </div>
                    <div>
                      <span className="text-neutral-7">投稿数：</span>
                      {competition.submissionCount ?? 0}
                      {competition.maxParticipants ? ` / ${competition.maxParticipants}` : ''}
                    </div>
                    <div>
                      <span className="text-neutral-7">提交时间：</span>
                      {new Date(competition.startTime).toLocaleString('zh-CN')} -{' '}
                      {new Date(competition.endTime).toLocaleString('zh-CN')}
                    </div>
                    <div>
                      <span className="text-neutral-7">投票时间：</span>
                      {new Date(competition.votingStartTime).toLocaleString('zh-CN')} -{' '}
                      {new Date(competition.votingEndTime).toLocaleString('zh-CN')}
                    </div>
                  </div>
                </CardContent>
              </Card>

              {phase === CompetitionStatus.PUBLISHED && !competition.currentUserSubmission && (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-title-20">提交作品</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="space-y-2">
                      <label htmlFor="submission-title" className="text-label-12 text-neutral-7">
                        标题
                      </label>
                      <Input
                        id="submission-title"
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        placeholder="请输入作品标题"
                      />
                    </div>
                    <div className="space-y-2">
                      <label htmlFor="submission-content" className="text-label-12 text-neutral-7">
                        正文
                      </label>
                      <Textarea
                        id="submission-content"
                        value={content}
                        onChange={(e) => setContent(e.target.value)}
                        placeholder="请输入参赛作品正文..."
                        rows={12}
                      />
                    </div>
                    <div className="flex items-center justify-between">
                      <p className="text-copy-14 text-neutral-8">
                        词数：<span className="font-medium">{countWords(content)}</span>
                        {competition.wordLimitMin > 0 && competition.wordLimitMax > 0 && (
                          <span className="text-neutral-7 ml-1">
                            （{competition.wordLimitMin}-{competition.wordLimitMax} 词）
                          </span>
                        )}
                      </p>
                      <Button
                        onClick={handleSubmit}
                        disabled={!title.trim() || !content.trim() || submitting}
                      >
                        {submitting ? (
                          <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                        ) : (
                          <Send className="w-4 h-4 mr-2" />
                        )}
                        提交作品
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )}

              {competition.currentUserSubmission && (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-title-20">我的作品</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="flex items-start justify-between gap-4">
                      <div>
                        <p className="text-title-18 font-medium text-neutral-10">
                          {competition.currentUserSubmission.title}
                        </p>
                        <p className="text-label-12 text-neutral-7 mt-1">
                          提交于{' '}
                          {new Date(competition.currentUserSubmission.submittedAt).toLocaleString(
                            'zh-CN',
                          )}
                        </p>
                      </div>
                      <Badge variant="secondary">
                        {
                          CompetitionSubmissionStatusLabels[
                            competition.currentUserSubmission.status
                          ]
                        }
                      </Badge>
                    </div>
                    <p className="text-copy-16 text-neutral-10 leading-relaxed whitespace-pre-wrap font-serif">
                      {competition.currentUserSubmission.content}
                    </p>
                    <div className="flex flex-wrap items-center gap-4 text-copy-14 text-neutral-8">
                      <span>词数：{competition.currentUserSubmission.wordCount}</span>
                      {competition.currentUserSubmission.score !== null && (
                        <span>得分：{competition.currentUserSubmission.score}</span>
                      )}
                      {competition.currentUserSubmission.rank !== null && (
                        <span>排名：第 {competition.currentUserSubmission.rank} 名</span>
                      )}
                      <span>票数：{competition.currentUserSubmission.votes}</span>
                    </div>
                  </CardContent>
                </Card>
              )}

              {(phase === CompetitionStatus.VOTING || phase === CompetitionStatus.CLOSED) && (
                <div className="space-y-4">
                  <h2 className="text-title-20 font-medium text-neutral-10">排行榜</h2>
                  {leaderboard && leaderboard.entries.length > 0 ? (
                    <div className="space-y-3">
                      {leaderboard.entries.map((entry) => {
                        const isOwn = entry.studentId === currentUserId;
                        const canVote =
                          phase === CompetitionStatus.VOTING && !isOwn && currentUserId;
                        return (
                          <Card key={entry.submissionId}>
                            <CardContent className="p-4">
                              <div className="flex items-start justify-between gap-4">
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2 mb-1">
                                    <span className="text-title-18 font-medium text-accent w-10">
                                      #{entry.rank}
                                    </span>
                                    <span className="text-copy-14 text-neutral-8">
                                      {entry.studentName}
                                    </span>
                                    {isOwn && <Badge variant="secondary">我</Badge>}
                                  </div>
                                  <p className="text-copy-16 text-neutral-10 font-medium">
                                    {entry.title}
                                  </p>
                                  <div className="flex flex-wrap items-center gap-3 mt-2 text-label-12 text-neutral-7">
                                    <span>词数：{entry.wordCount}</span>
                                    {entry.score !== null && <span>得分：{entry.score}</span>}
                                    <span>票数：{entry.votes}</span>
                                  </div>
                                </div>
                                {canVote && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => handleVote(entry.submissionId)}
                                    disabled={votingId === entry.submissionId}
                                  >
                                    <ThumbsUp className="w-4 h-4 mr-1" />
                                    投票
                                  </Button>
                                )}
                              </div>
                            </CardContent>
                          </Card>
                        );
                      })}
                    </div>
                  ) : (
                    <Card>
                      <CardContent className="py-12 text-center">
                        <p className="text-neutral-8">暂无排行榜数据</p>
                      </CardContent>
                    </Card>
                  )}
                </div>
              )}
            </>
          ) : null}
        </div>
      </DashboardLayout>
    </RoleGuard>
  );
}
