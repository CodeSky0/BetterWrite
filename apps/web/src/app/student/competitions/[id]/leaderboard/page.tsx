'use client';

import { DashboardLayout } from '@/components/layout/dashboard-layout';
import { RoleGuard } from '@/components/layout/role-guard';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { fetcher } from '@/lib/api/fetcher';
import { useAuth } from '@/lib/auth-store';
import {
  type Competition,
  type CompetitionLeaderboard,
  CompetitionStatusLabels,
  EducationStageLabels,
  TopicTypeLabels,
  UserRole,
} from '@betterwrite/shared';
import { ArrowLeft, Trophy } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';

export default function StudentCompetitionLeaderboardPage() {
  const params = useParams();
  const id = params.id as string;
  const { user } = useAuth();

  const [competition, setCompetition] = useState<Competition | null>(null);
  const [leaderboard, setLeaderboard] = useState<CompetitionLeaderboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    Promise.all([fetcher.getCompetition(id), fetcher.getCompetitionLeaderboard(id)])
      .then(([detailRes, leaderboardRes]) => {
        if (cancelled) return;
        if (detailRes.success && detailRes.data) {
          setCompetition(detailRes.data);
        } else {
          setError(detailRes.error ?? '获取竞赛信息失败');
        }
        if (leaderboardRes.success && leaderboardRes.data) {
          setLeaderboard(leaderboardRes.data);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '加载失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [id]);

  const currentUserId = user?.id;

  return (
    <RoleGuard allowedRoles={[UserRole.STUDENT]}>
      <DashboardLayout>
        <div className="max-w-4xl mx-auto space-y-6">
          <div className="flex items-center gap-2">
            <Link href={`/student/competitions/${id}`}>
              <Button variant="ghost" size="sm">
                <ArrowLeft className="w-4 h-4 mr-1" />
                返回竞赛
              </Button>
            </Link>
          </div>

          {loading ? (
            <p className="text-neutral-8">加载中...</p>
          ) : error && !leaderboard ? (
            <p className="text-error">{error}</p>
          ) : (
            <>
              <div>
                <div className="flex flex-wrap items-center gap-2 mb-2">
                  {competition?.status && (
                    <Badge variant="outline">
                      {CompetitionStatusLabels[
                        competition.status as keyof typeof CompetitionStatusLabels
                      ] ?? competition.status}
                    </Badge>
                  )}
                  {competition?.stage && (
                    <Badge variant="outline">
                      {EducationStageLabels[competition.stage] ?? competition.stage}
                    </Badge>
                  )}
                  {competition?.topicType && (
                    <Badge variant="outline">
                      {TopicTypeLabels[competition.topicType as keyof typeof TopicTypeLabels] ??
                        competition.topicType}
                    </Badge>
                  )}
                </div>
                <h1 className="text-title-24 font-serif font-medium text-neutral-10">
                  {leaderboard?.title ?? competition?.title ?? '排行榜'}
                </h1>
                <p className="text-copy-14 text-neutral-8 mt-1">
                  生成时间：
                  {leaderboard?.generatedAt
                    ? new Date(leaderboard.generatedAt).toLocaleString('zh-CN')
                    : '-'}
                </p>
              </div>

              {leaderboard && leaderboard.entries.length > 0 ? (
                <div className="space-y-3">
                  {leaderboard.entries.map((entry) => {
                    const isOwn = entry.studentId === currentUserId;
                    return (
                      <Card key={entry.submissionId}>
                        <CardContent className="p-4">
                          <div className="flex items-center gap-4">
                            <div
                              className={`w-12 h-12 rounded-full flex items-center justify-center text-title-18 font-medium ${
                                entry.rank === 1
                                  ? 'bg-yellow-100 text-yellow-700'
                                  : entry.rank === 2
                                    ? 'bg-gray-100 text-gray-700'
                                    : entry.rank === 3
                                      ? 'bg-orange-100 text-orange-700'
                                      : 'bg-neutral-2 text-neutral-7'
                              }`}
                            >
                              {entry.rank <= 3 ? <Trophy className="w-5 h-5" /> : entry.rank}
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-2 mb-1">
                                <span className="text-copy-16 font-medium text-neutral-10">
                                  {entry.studentName}
                                </span>
                                {isOwn && <Badge variant="secondary">我</Badge>}
                              </div>
                              <p className="text-copy-16 text-neutral-10 font-medium">
                                {entry.title}
                              </p>
                            </div>
                            <div className="text-right shrink-0">
                              <p className="text-title-18 font-medium text-accent">
                                {entry.score ?? '-'}
                              </p>
                              <p className="text-label-12 text-neutral-7">
                                {entry.votes} 票 · {entry.wordCount} 词
                              </p>
                            </div>
                          </div>
                        </CardContent>
                      </Card>
                    );
                  })}
                </div>
              ) : (
                <Card>
                  <CardContent className="py-12 text-center">
                    <Trophy className="w-10 h-10 text-neutral-7 mx-auto mb-3" />
                    <p className="text-neutral-8">暂无排行榜数据</p>
                  </CardContent>
                </Card>
              )}
            </>
          )}
        </div>
      </DashboardLayout>
    </RoleGuard>
  );
}
