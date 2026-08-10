'use client';

import { DashboardLayout } from '@/components/layout/dashboard-layout';
import { RoleGuard } from '@/components/layout/role-guard';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { fetcher } from '@/lib/api/fetcher';
import {
  type Competition,
  CompetitionStatus,
  CompetitionStatusLabels,
  type CompetitionSubmission,
  CompetitionSubmissionStatus,
  CompetitionSubmissionStatusLabels,
  EducationStageLabels,
  TopicTypeLabels,
  UserRole,
} from '@betterwrite/shared';
import { BarChart3, Pencil, Play, Plus, Search, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

const PAGE_SIZE = 10;

type FormData = {
  title: string;
  description: string;
  coverImageUrl: string;
  stage: 'junior' | 'senior';
  topicType: string;
  topicCategory: string;
  requirements: string;
  wordLimitMin: number;
  wordLimitMax: number;
  startTime: string;
  endTime: string;
  votingStartTime: string;
  votingEndTime: string;
  isPublic: boolean;
  minParticipants: string;
  maxParticipants: string;
};

const emptyForm: FormData = {
  title: '',
  description: '',
  coverImageUrl: '',
  stage: 'junior',
  topicType: '',
  topicCategory: '',
  requirements: '',
  wordLimitMin: 80,
  wordLimitMax: 125,
  startTime: '',
  endTime: '',
  votingStartTime: '',
  votingEndTime: '',
  isPublic: false,
  minParticipants: '',
  maxParticipants: '',
};

function toDatetimeLocalValue(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function TeacherCompetitionsPage() {
  const [competitions, setCompetitions] = useState<
    Array<Competition & { submissionCount?: number }>
  >([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [keyword, setKeyword] = useState('');
  const [status, setStatus] = useState<string>('');
  const [stage, setStage] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Competition | null>(null);
  const [form, setForm] = useState<FormData>(emptyForm);
  const [saving, setSaving] = useState(false);

  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [actingId, setActingId] = useState<string | null>(null);

  const [submissionsOpen, setSubmissionsOpen] = useState(false);
  const [submissionsCompetition, setSubmissionsCompetition] = useState<Competition | null>(null);
  const [submissions, setSubmissions] = useState<
    Array<CompetitionSubmission & { student?: { id: string; name: string } }>
  >([]);
  const [submissionsLoading, setSubmissionsLoading] = useState(false);
  const [scoringId, setScoringId] = useState<string | null>(null);
  const [scoreValues, setScoreValues] = useState<Record<string, string>>({});

  const loadCompetitions = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetcher
      .listTeacherCompetitions({
        status: status || undefined,
        stage: stage || undefined,
        page,
        pageSize: PAGE_SIZE,
      })
      .then(async (res) => {
        if (cancelled) return;
        if (res.success && res.data) {
          const list = res.data.list as Array<Competition & { submissionCount?: number }>;
          const details = await Promise.all(
            list.map((c) =>
              fetcher
                .getTeacherCompetition(c.id)
                .then((detailRes) =>
                  detailRes.success && detailRes.data
                    ? { id: c.id, submissionCount: detailRes.data.submissionCount }
                    : { id: c.id, submissionCount: undefined },
                ),
            ),
          );
          const countMap = new Map(details.map((d) => [d.id, d.submissionCount]));
          setCompetitions(list.map((c) => ({ ...c, submissionCount: countMap.get(c.id) })));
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

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm);
    setDialogOpen(true);
  };

  const openEdit = (c: Competition) => {
    setEditing(c);
    setForm({
      title: c.title,
      description: c.description ?? '',
      coverImageUrl: c.coverImageUrl ?? '',
      stage: c.stage,
      topicType: c.topicType,
      topicCategory: c.topicCategory ?? '',
      requirements: c.requirements,
      wordLimitMin: c.wordLimitMin,
      wordLimitMax: c.wordLimitMax,
      startTime: toDatetimeLocalValue(c.startTime),
      endTime: toDatetimeLocalValue(c.endTime),
      votingStartTime: toDatetimeLocalValue(c.votingStartTime),
      votingEndTime: toDatetimeLocalValue(c.votingEndTime),
      isPublic: c.isPublic,
      minParticipants: c.minParticipants?.toString() ?? '',
      maxParticipants: c.maxParticipants?.toString() ?? '',
    });
    setDialogOpen(true);
  };

  const buildPayload = () => {
    return {
      title: form.title.trim(),
      description: form.description.trim() || undefined,
      coverImageUrl: form.coverImageUrl.trim() || undefined,
      stage: form.stage,
      topicType: form.topicType.trim(),
      topicCategory: form.topicCategory.trim() || undefined,
      requirements: form.requirements.trim(),
      wordLimitMin: Number(form.wordLimitMin),
      wordLimitMax: Number(form.wordLimitMax),
      startTime: new Date(form.startTime).toISOString(),
      endTime: new Date(form.endTime).toISOString(),
      votingStartTime: new Date(form.votingStartTime).toISOString(),
      votingEndTime: new Date(form.votingEndTime).toISOString(),
      isPublic: form.isPublic,
      minParticipants: form.minParticipants ? Number(form.minParticipants) : undefined,
      maxParticipants: form.maxParticipants ? Number(form.maxParticipants) : undefined,
    };
  };

  const handleSave = async () => {
    if (
      !form.title.trim() ||
      !form.topicType.trim() ||
      !form.requirements.trim() ||
      !form.startTime ||
      !form.endTime ||
      !form.votingStartTime ||
      !form.votingEndTime
    ) {
      return;
    }
    setSaving(true);
    try {
      const payload = buildPayload();
      const res = editing
        ? await fetcher.updateCompetition(editing.id, payload)
        : await fetcher.createCompetition(payload);
      if (res.success) {
        setDialogOpen(false);
        loadCompetitions();
      } else {
        setError(res.error ?? '保存失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    setDeletingId(id);
    try {
      const res = await fetcher.deleteCompetition(id);
      if (res.success) {
        loadCompetitions();
      } else {
        setError(res.error ?? '删除失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    } finally {
      setDeletingId(null);
    }
  };

  const handleAction = async (
    id: string,
    action: 'publish' | 'start-voting' | 'close',
    label: string,
  ) => {
    setActingId(id);
    try {
      const res =
        action === 'publish'
          ? await fetcher.publishCompetition(id)
          : action === 'start-voting'
            ? await fetcher.startCompetitionVoting(id)
            : await fetcher.closeCompetition(id);
      if (res.success) {
        loadCompetitions();
      } else {
        setError(res.error ?? `${label}失败`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : `${label}失败`);
    } finally {
      setActingId(null);
    }
  };

  const openSubmissions = async (c: Competition) => {
    setSubmissionsCompetition(c);
    setSubmissionsOpen(true);
    setSubmissionsLoading(true);
    setScoreValues({});
    try {
      const res = await fetcher.getTeacherCompetitionSubmissions(c.id);
      if (res.success && res.data) {
        setSubmissions(res.data);
      } else {
        setError(res.error ?? '获取投稿失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取投稿失败');
    } finally {
      setSubmissionsLoading(false);
    }
  };

  const handleScore = async (submissionId: string) => {
    const score = Number(scoreValues[submissionId]);
    if (Number.isNaN(score) || !submissionsCompetition) return;
    setScoringId(submissionId);
    try {
      const res = await fetcher.scoreCompetitionSubmission(
        submissionsCompetition.id,
        submissionId,
        score,
      );
      if (res.success && res.data) {
        const score = res.data.score;
        setSubmissions((prev) => prev.map((s) => (s.id === submissionId ? { ...s, score } : s)));
      } else {
        setError(res.error ?? '评分失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '评分失败');
    } finally {
      setScoringId(null);
    }
  };

  const handleApprove = async (submissionId: string, status: 'approved' | 'disqualified') => {
    if (!submissionsCompetition) return;
    try {
      const res = await fetcher.approveCompetitionSubmission(
        submissionsCompetition.id,
        submissionId,
        status,
      );
      if (res.success && res.data) {
        const nextStatus = res.data.status;
        setSubmissions((prev) =>
          prev.map((s) => (s.id === submissionId ? { ...s, status: nextStatus } : s)),
        );
      } else {
        setError(res.error ?? '操作失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const filteredCompetitions = competitions.filter((c) =>
    keyword
      ? c.title.toLowerCase().includes(keyword.toLowerCase()) ||
        c.requirements.toLowerCase().includes(keyword.toLowerCase())
      : true,
  );

  return (
    <RoleGuard allowedRoles={[UserRole.TEACHER, UserRole.SCHOOL_ADMIN, UserRole.SUPER_ADMIN]}>
      <DashboardLayout>
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <h1 className="text-title-24 font-serif font-medium text-neutral-10">写作竞赛管理</h1>
            <Button onClick={openCreate}>
              <Plus className="w-4 h-4 mr-2" />
              新建竞赛
            </Button>
          </div>

          <Card>
            <CardContent className="p-4">
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex flex-col gap-1">
                  <label htmlFor="teacher-comp-status" className="text-label-12 text-neutral-7">
                    状态
                  </label>
                  <select
                    id="teacher-comp-status"
                    value={status}
                    onChange={(e) => {
                      setStatus(e.target.value);
                      setPage(1);
                    }}
                    className="h-10 rounded-md ring-1 ring-border bg-paper px-3 text-copy-14 text-neutral-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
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
                  <label htmlFor="teacher-comp-stage" className="text-label-12 text-neutral-7">
                    学段
                  </label>
                  <select
                    id="teacher-comp-stage"
                    value={stage}
                    onChange={(e) => {
                      setStage(e.target.value);
                      setPage(1);
                    }}
                    className="h-10 rounded-md ring-1 ring-border bg-paper px-3 text-copy-14 text-neutral-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <option value="">全部</option>
                    {Object.entries(EducationStageLabels).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-col gap-1 flex-1 min-w-[200px]">
                  <label htmlFor="teacher-comp-keyword" className="text-label-12 text-neutral-7">
                    关键词
                  </label>
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-neutral-7" />
                    <Input
                      id="teacher-comp-keyword"
                      value={keyword}
                      onChange={(e) => {
                        setKeyword(e.target.value);
                        setPage(1);
                      }}
                      placeholder="搜索标题、要求"
                      className="pl-9"
                    />
                  </div>
                </div>
                {(status || stage || keyword) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setStatus('');
                      setStage('');
                      setKeyword('');
                      setPage(1);
                    }}
                  >
                    <X className="w-4 h-4 mr-1" />
                    重置
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          {loading && <p className="text-neutral-8">加载中...</p>}
          {error && <p className="text-error">{error}</p>}

          {!loading && filteredCompetitions.length === 0 && (
            <Card>
              <CardContent className="py-12 text-center">
                <p className="text-neutral-8">暂无竞赛，点击右上角新建</p>
              </CardContent>
            </Card>
          )}

          <div className="grid grid-cols-1 gap-4">
            {filteredCompetitions.map((c) => (
              <Card key={c.id}>
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 mb-2">
                        <Badge
                          variant={c.status === CompetitionStatus.PUBLISHED ? 'default' : 'outline'}
                        >
                          {CompetitionStatusLabels[c.status] ?? c.status}
                        </Badge>
                        <Badge variant="outline">{EducationStageLabels[c.stage] ?? c.stage}</Badge>
                        {c.topicType && (
                          <Badge variant="outline">
                            {TopicTypeLabels[c.topicType as keyof typeof TopicTypeLabels] ??
                              c.topicType}
                          </Badge>
                        )}
                        {c.isPublic ? (
                          <Badge variant="secondary">公开</Badge>
                        ) : (
                          <Badge variant="outline">私有</Badge>
                        )}
                      </div>
                      <CardTitle className="text-title-18 font-medium">{c.title}</CardTitle>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <Button variant="ghost" size="icon" onClick={() => openSubmissions(c)}>
                        <BarChart3 className="w-4 h-4 text-neutral-7" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => openEdit(c)}>
                        <Pencil className="w-4 h-4 text-neutral-7" />
                      </Button>
                      {c.status === CompetitionStatus.DRAFT && (
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => handleAction(c.id, 'publish', '发布')}
                          disabled={actingId === c.id}
                        >
                          <Play className="w-4 h-4 text-accent" />
                        </Button>
                      )}
                      {c.status === CompetitionStatus.PUBLISHED && (
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => handleAction(c.id, 'start-voting', '开始投票')}
                          disabled={actingId === c.id}
                        >
                          <BarChart3 className="w-4 h-4 text-accent" />
                        </Button>
                      )}
                      {c.status === CompetitionStatus.VOTING && (
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => handleAction(c.id, 'close', '结束')}
                          disabled={actingId === c.id}
                        >
                          <X className="w-4 h-4 text-error" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => handleDelete(c.id)}
                        disabled={deletingId === c.id}
                      >
                        <Trash2 className="w-4 h-4 text-error" />
                      </Button>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="pt-0">
                  <p className="text-copy-14 text-neutral-8 line-clamp-2 mb-3">{c.requirements}</p>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-label-12 text-neutral-7">
                    <span>投稿数：{c.submissionCount ?? 0}</span>
                    {c.maxParticipants && <span>人数上限：{c.maxParticipants}</span>}
                    <span>
                      提交时间：{new Date(c.startTime).toLocaleString('zh-CN')} -{' '}
                      {new Date(c.endTime).toLocaleString('zh-CN')}
                    </span>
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

          <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
            <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>{editing ? '编辑竞赛' : '新建竞赛'}</DialogTitle>
                <DialogDescription>
                  配置竞赛基本信息与时间安排，保存后可在列表中发布。
                </DialogDescription>
              </DialogHeader>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 py-4">
                <div className="space-y-2 sm:col-span-2">
                  <Label htmlFor="form-title">标题</Label>
                  <Input
                    id="form-title"
                    value={form.title}
                    onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                    placeholder="如：高中英语议论文写作竞赛"
                  />
                </div>
                <div className="space-y-2 sm:col-span-2">
                  <Label htmlFor="form-description">简介（可选）</Label>
                  <Input
                    id="form-description"
                    value={form.description}
                    onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                    placeholder="简要介绍竞赛背景"
                  />
                </div>
                <div className="space-y-2 sm:col-span-2">
                  <Label htmlFor="form-cover">封面图 URL（可选）</Label>
                  <Input
                    id="form-cover"
                    value={form.coverImageUrl}
                    onChange={(e) => setForm((f) => ({ ...f, coverImageUrl: e.target.value }))}
                    placeholder="https://example.com/cover.jpg"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="form-stage">学段</Label>
                  <Select
                    value={form.stage}
                    onValueChange={(v) =>
                      setForm((f) => ({ ...f, stage: v as 'junior' | 'senior' }))
                    }
                  >
                    <SelectTrigger id="form-stage">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="junior">初中</SelectItem>
                      <SelectItem value="senior">高中</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="form-topic">话题类型</Label>
                  <Select
                    value={form.topicType || 'none'}
                    onValueChange={(v) =>
                      setForm((f) => ({ ...f, topicType: v === 'none' ? '' : v }))
                    }
                  >
                    <SelectTrigger id="form-topic">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">无</SelectItem>
                      {Object.entries(TopicTypeLabels).map(([value, label]) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2 sm:col-span-2">
                  <Label htmlFor="form-category">话题分类（可选）</Label>
                  <Input
                    id="form-category"
                    value={form.topicCategory}
                    onChange={(e) => setForm((f) => ({ ...f, topicCategory: e.target.value }))}
                    placeholder="如：社会热点"
                  />
                </div>
                <div className="space-y-2 sm:col-span-2">
                  <Label htmlFor="form-requirements">写作要求</Label>
                  <Textarea
                    id="form-requirements"
                    value={form.requirements}
                    onChange={(e) => setForm((f) => ({ ...f, requirements: e.target.value }))}
                    rows={4}
                    placeholder="请输入写作要求、评分标准等"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="form-min">最少词数</Label>
                  <Input
                    id="form-min"
                    type="number"
                    value={form.wordLimitMin}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, wordLimitMin: Number(e.target.value) }))
                    }
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="form-max">最多词数</Label>
                  <Input
                    id="form-max"
                    type="number"
                    value={form.wordLimitMax}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, wordLimitMax: Number(e.target.value) }))
                    }
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="form-start">提交开始时间</Label>
                  <Input
                    id="form-start"
                    type="datetime-local"
                    value={form.startTime}
                    onChange={(e) => setForm((f) => ({ ...f, startTime: e.target.value }))}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="form-end">提交结束时间</Label>
                  <Input
                    id="form-end"
                    type="datetime-local"
                    value={form.endTime}
                    onChange={(e) => setForm((f) => ({ ...f, endTime: e.target.value }))}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="form-voting-start">投票开始时间</Label>
                  <Input
                    id="form-voting-start"
                    type="datetime-local"
                    value={form.votingStartTime}
                    onChange={(e) => setForm((f) => ({ ...f, votingStartTime: e.target.value }))}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="form-voting-end">投票结束时间</Label>
                  <Input
                    id="form-voting-end"
                    type="datetime-local"
                    value={form.votingEndTime}
                    onChange={(e) => setForm((f) => ({ ...f, votingEndTime: e.target.value }))}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="form-min-p">最少人数（可选）</Label>
                  <Input
                    id="form-min-p"
                    type="number"
                    value={form.minParticipants}
                    onChange={(e) => setForm((f) => ({ ...f, minParticipants: e.target.value }))}
                    placeholder="1"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="form-max-p">最多人数（可选）</Label>
                  <Input
                    id="form-max-p"
                    type="number"
                    value={form.maxParticipants}
                    onChange={(e) => setForm((f) => ({ ...f, maxParticipants: e.target.value }))}
                    placeholder="不限"
                  />
                </div>
                <div className="space-y-2 sm:col-span-2 flex items-center gap-2">
                  <input
                    id="form-public"
                    type="checkbox"
                    checked={form.isPublic}
                    onChange={(e) => setForm((f) => ({ ...f, isPublic: e.target.checked }))}
                    className="rounded border-border"
                  />
                  <Label htmlFor="form-public" className="cursor-pointer">
                    公开竞赛（所有学生可见）
                  </Label>
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setDialogOpen(false)}>
                  取消
                </Button>
                <Button
                  onClick={handleSave}
                  disabled={
                    saving ||
                    !form.title.trim() ||
                    !form.topicType.trim() ||
                    !form.requirements.trim() ||
                    !form.startTime ||
                    !form.endTime ||
                    !form.votingStartTime ||
                    !form.votingEndTime
                  }
                >
                  {saving ? '保存中...' : '保存'}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          <Dialog open={submissionsOpen} onOpenChange={setSubmissionsOpen}>
            <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>投稿管理</DialogTitle>
                <DialogDescription>{submissionsCompetition?.title} 的投稿列表</DialogDescription>
              </DialogHeader>
              <div className="py-4 space-y-3">
                {submissionsLoading ? (
                  <p className="text-neutral-8">加载中...</p>
                ) : submissions.length === 0 ? (
                  <p className="text-neutral-8">暂无投稿</p>
                ) : (
                  submissions.map((s) => (
                    <Card key={s.id}>
                      <CardContent className="p-4 space-y-3">
                        <div className="flex items-start justify-between gap-4">
                          <div>
                            <p className="text-copy-16 font-medium text-neutral-10">
                              {s.title ?? '未命名'}
                            </p>
                            <p className="text-label-12 text-neutral-7">
                              {s.student?.name ?? '匿名'} · {s.wordCount} 词 ·
                              {new Date(s.submittedAt).toLocaleString('zh-CN')}
                            </p>
                          </div>
                          <Badge variant="outline">
                            {CompetitionSubmissionStatusLabels[s.status] ?? s.status}
                          </Badge>
                        </div>
                        <p className="text-copy-14 text-neutral-10 leading-relaxed whitespace-pre-wrap font-serif line-clamp-4">
                          {s.content}
                        </p>
                        <div className="flex flex-wrap items-end gap-3">
                          <div className="flex items-center gap-2">
                            <Input
                              type="number"
                              className="w-24"
                              placeholder="得分"
                              value={scoreValues[s.id] ?? s.score ?? ''}
                              onChange={(e) =>
                                setScoreValues((prev) => ({ ...prev, [s.id]: e.target.value }))
                              }
                            />
                            <Button
                              size="sm"
                              onClick={() => handleScore(s.id)}
                              disabled={scoringId === s.id}
                            >
                              评分
                            </Button>
                          </div>
                          {s.status === CompetitionSubmissionStatus.SUBMITTED && (
                            <>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => handleApprove(s.id, 'approved')}
                              >
                                通过
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => handleApprove(s.id, 'disqualified')}
                              >
                                取消资格
                              </Button>
                            </>
                          )}
                          <span className="text-label-12 text-neutral-7">票数：{s.votes}</span>
                        </div>
                      </CardContent>
                    </Card>
                  ))
                )}
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </DashboardLayout>
    </RoleGuard>
  );
}
