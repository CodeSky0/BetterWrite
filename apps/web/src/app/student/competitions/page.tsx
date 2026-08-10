'use client';

import { DashboardLayout } from '@/components/layout/dashboard-layout';
import { RoleGuard } from '@/components/layout/role-guard';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { fetcher } from '@/lib/api/fetcher';
import {
  type CompetitionDetail,
  CompetitionStatus,
  CompetitionStatusLabels,
  CompetitionSubmissionStatusLabels,
  EducationStageLabels,
  UserRole,
} from '@betterwrite/shared';
import { ChevronRight, Trophy } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

const PAGE_SIZE = 10;

export default function StudentCompetitionsPage() {
  const [competitions, setCompetitions] = useState<CompetitionDetail[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<string>('');
  const [stage, setStage] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadCompetitions = useCallback(() => {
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
          setError(res.error ?? '获取竞赛失败');
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '获取竞赛失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [status, stage, page]);

  useEffect(() => {
    return loadCompetitions();
  }, [loadCompetitions]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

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

  return (
    <RoleGuard allowedRoles={[UserRole.STUDENT]}>
      <DashboardLayout>
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div>
              <h1 className="text-title-24 font-serif font-medium text-neutral-10">写作竞赛</h1>
              <p className="text-copy-14 text-neutral-8 mt-1">参与竞赛、投票并查看排行榜</p>
            </div>
          </div>

          <Card>
            <CardContent className="p-4">
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex flex-col gap-1">
                  <label htmlFor="comp-status" className="text-label-12 text-neutral-7">
                    状态
                  </label>
                  <select
                    id="comp-status"
                    value={status}
                    onChange={(e) => {
                      setStatus(e.target.value);
                      setPage(1);
                    }}
                    className="h-10 rounded-md ring-1 ring-border bg-paper px-3 text-copy-14 text-neutral-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-all duration-fast ease-yohaku"
                  >
                    <option value="">全部</option>
                    {Object.entries(CompetitionStatusLabels).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-col gap-1">
                  <label htmlFor="comp-stage" className="text-label-12 text-neutral-7">
                    学段
                  </label>
                  <select
                    id="comp-stage"
                    value={stage}
                    onChange={(e) => {
                      setStage(e.target.value);
                      setPage(1);
                    }}
                    className="h-10 rounded-md ring-1 ring-border bg-paper px-3 text-copy-14 text-neutral-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-all duration-fast ease-yohaku"
                  >
                    <option value="">全部</option>
                    {Object.entries(EducationStageLabels).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </CardContent>
          </Card>

          {loading && <p className="text-neutral-8">加载中...</p>}
          {error && <p className="text-error">{error}</p>}

          {!loading && competitions.length === 0 && (
            <Card>
              <CardContent className="py-12 text-center">
                <Trophy className="w-10 h-10 text-neutral-7 mx-auto mb-3" />
                <p className="text-neutral-8">暂无可参与的竞赛</p>
              </CardContent>
            </Card>
          )}

          <div className="grid grid-cols-1 gap-4">
            {competitions.map((competition) => (
              <Card key={competition.id}>
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 mb-2">
                        <Badge variant={getStatusBadgeVariant(competition.status)}>
                          {CompetitionStatusLabels[
                            competition.status as keyof typeof CompetitionStatusLabels
                          ] ?? competition.status}
                        </Badge>
                        <Badge variant="outline">
                          {EducationStageLabels[competition.stage] ?? competition.stage}
                        </Badge>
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
                      <CardTitle className="text-title-18 font-medium">
                        {competition.title}
                      </CardTitle>
                    </div>
                    <Link href={`/student/competitions/${competition.id}`}>
                      <Button variant="ghost" size="icon" aria-label="查看详情">
                        <ChevronRight className="w-4 h-4 text-neutral-7" />
                      </Button>
                    </Link>
                  </div>
                </CardHeader>
                <CardContent className="pt-0">
                  <p className="text-copy-14 text-neutral-8 line-clamp-2 mb-3">
                    {competition.description ?? competition.requirements}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-label-12 text-neutral-7">
                    <span>
                      提交时间：{new Date(competition.startTime).toLocaleString('zh-CN')} -{' '}
                      {new Date(competition.endTime).toLocaleString('zh-CN')}
                    </span>
                    <span>投稿数：{competition.submissionCount ?? 0}</span>
                    {competition.wordLimitMin > 0 && competition.wordLimitMax > 0 && (
                      <span>
                        字数：{competition.wordLimitMin}-{competition.wordLimitMax} 词
                      </span>
                    )}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between gap-4 pt-2">
              <Button
                variant="outline"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1}
              >
                上一页
              </Button>
              <span className="text-copy-14 text-neutral-8">
                第 {page} / {totalPages} 页，共 {total} 条
              </span>
              <Button
                variant="outline"
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page >= totalPages}
              >
                下一页
              </Button>
            </div>
          )}
        </div>
      </DashboardLayout>
    </RoleGuard>
  );
}
