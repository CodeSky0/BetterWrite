'use client';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { fetcher } from '@/lib/api/fetcher';
import { useAuth } from '@/lib/auth-store';
import type { ParentBoundStudent, ParentDashboardSummary } from '@betterwrite/shared';
import { GraduationCap, Link2, TrendingUp, Users, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';

function ScoreChange({ value }: { value: number | null }) {
  if (value === null) return <span className="text-neutral-7">—</span>;
  const isUp = value >= 0;
  return (
    <span className={`text-copy-14 font-medium ${isUp ? 'text-success' : 'text-error'}`}>
      {isUp ? '↑' : '↓'} {Math.abs(value)}
    </span>
  );
}

export default function ParentDashboardPage() {
  const router = useRouter();
  const { user, logout } = useAuth();

  const [summary, setSummary] = useState<ParentDashboardSummary | null>(null);
  const [bindings, setBindings] = useState<ParentBoundStudent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [studentNo, setStudentNo] = useState('');
  const [relationLabel, setRelationLabel] = useState('');
  const [bindingLoading, setBindingLoading] = useState(false);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [dashboardRes, bindingsRes] = await Promise.all([
        fetcher.getParentDashboard(),
        fetcher.getParentBindings(),
      ]);
      if (dashboardRes.success && dashboardRes.data) {
        setSummary(dashboardRes.data);
      } else {
        setError(dashboardRes.error ?? '加载看板失败');
      }
      if (bindingsRes.success && bindingsRes.data) {
        setBindings(bindingsRes.data);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载看板失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  const handleBind = async () => {
    if (!studentNo.trim()) return;
    setBindingLoading(true);
    setError(null);
    try {
      const res = await fetcher.bindParentStudent({
        studentNo: studentNo.trim(),
        relationLabel: relationLabel.trim() || undefined,
      });
      if (res.success) {
        setStudentNo('');
        setRelationLabel('');
        await loadDashboard();
      } else {
        setError(res.error ?? '绑定失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '绑定失败');
    } finally {
      setBindingLoading(false);
    }
  };

  const handleUnbind = async (bindingId: string) => {
    try {
      const res = await fetcher.unbindParentStudent(bindingId);
      if (res.success) {
        await loadDashboard();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '解绑失败');
    }
  };

  const handleLogout = async () => {
    await logout();
    router.push('/login');
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-title-24 font-serif font-medium text-neutral-10">学习看板</h1>
          <p className="text-copy-14 text-neutral-8 mt-1">
            {user?.name ? `${user.name}，欢迎回来` : '查看孩子的学习进度'}
          </p>
        </div>
        <Button variant="outline" onClick={handleLogout}>
          退出登录
        </Button>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-title-18 font-medium flex items-center gap-2">
            <Link2 className="w-4 h-4" />
            绑定孩子
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="student-no">学生学号</Label>
              <Input
                id="student-no"
                value={studentNo}
                onChange={(e) => setStudentNo(e.target.value)}
                placeholder="输入孩子的学号"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="relation-label">关系（可选）</Label>
              <Input
                id="relation-label"
                value={relationLabel}
                onChange={(e) => setRelationLabel(e.target.value)}
                placeholder="如：爸爸、妈妈"
              />
            </div>
          </div>
          <Button onClick={handleBind} disabled={bindingLoading || !studentNo.trim()}>
            {bindingLoading ? '绑定中...' : '绑定孩子'}
          </Button>
        </CardContent>
      </Card>

      {bindings.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {bindings.map((b) => (
            <div
              key={b.bindingId}
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-accent/10 text-accent text-copy-14"
            >
              <Users className="w-3.5 h-3.5" />
              {b.studentName}
              {b.relationLabel ? `（${b.relationLabel}）` : null}
              <button
                type="button"
                onClick={() => handleUnbind(b.bindingId)}
                className="hover:text-error"
                aria-label="解绑"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {error && <p className="text-error text-copy-14">{error}</p>}

      {loading ? (
        <p className="text-neutral-8">加载中...</p>
      ) : !summary || summary.students.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <GraduationCap className="w-10 h-10 text-neutral-6 mx-auto mb-3" />
            <p className="text-neutral-8">尚未绑定孩子，请先输入学号进行绑定</p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4">
          {summary.students.map((student) => (
            <Card key={student.studentId}>
              <CardHeader className="pb-3">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                  <div>
                    <CardTitle className="text-title-18 font-medium flex items-center gap-2">
                      {student.studentName}
                      {student.relationLabel ? (
                        <span className="text-copy-14 font-normal text-neutral-8">
                          ({student.relationLabel})
                        </span>
                      ) : null}
                    </CardTitle>
                    <p className="text-copy-14 text-neutral-8 mt-0.5">
                      {student.schoolName ?? '未设置学校'} · 学号 {student.studentNo ?? '—'}
                    </p>
                  </div>
                  <div className="text-left sm:text-right">
                    <p className="text-title-24 font-medium text-neutral-10">
                      {student.averageScore !== null ? student.averageScore : '—'}
                    </p>
                    <p className="text-copy-14 text-neutral-8">近两周平均分</p>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="pt-0">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-4">
                  <div className="bg-neutral-2 rounded-lg p-3">
                    <p className="text-title-20 font-medium text-neutral-10">
                      {student.essaysSubmitted}
                    </p>
                    <p className="text-copy-14 text-neutral-8">近两周提交</p>
                  </div>
                  <div className="bg-neutral-2 rounded-lg p-3">
                    <p className="text-title-20 font-medium text-neutral-10 flex items-center gap-1">
                      <TrendingUp className="w-4 h-4" />
                      <ScoreChange value={student.scoreChange} />
                    </p>
                    <p className="text-copy-14 text-neutral-8">较上两周变化</p>
                  </div>
                  <div className="bg-neutral-2 rounded-lg p-3">
                    <p className="text-title-20 font-medium text-neutral-10">
                      {student.pendingTasks}
                    </p>
                    <p className="text-copy-14 text-neutral-8">待完成任务</p>
                  </div>
                  <div className="bg-neutral-2 rounded-lg p-3">
                    <p className="text-title-20 font-medium text-neutral-10 capitalize">
                      {student.weeklyReportStatus === 'generated'
                        ? '已生成'
                        : student.weeklyReportStatus === 'pending'
                          ? '生成中'
                          : student.weeklyReportStatus === 'failed'
                            ? '失败'
                            : '无'}
                    </p>
                    <p className="text-copy-14 text-neutral-8">学习周报</p>
                  </div>
                </div>

                {student.topErrorTypes.length > 0 && (
                  <div>
                    <p className="text-label-12 text-neutral-7 mb-2">错题 TOP 类型</p>
                    <div className="flex flex-wrap gap-2">
                      {student.topErrorTypes.map((t) => (
                        <span
                          key={t.type}
                          className="px-2.5 py-1 rounded-md bg-warning/10 text-warning text-copy-14"
                        >
                          {t.type} ({t.count})
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
