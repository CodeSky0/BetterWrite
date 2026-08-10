'use client';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { fetcher } from '@/lib/api/fetcher';
import { useAuth } from '@/lib/auth-store';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

export default function ParentRegisterPage() {
  const router = useRouter();
  const { login } = useAuth();

  const [form, setForm] = useState({
    name: '',
    email: '',
    password: '',
    studentNo: '',
    relationLabel: '',
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetcher.registerParent({
        name: form.name.trim(),
        email: form.email.trim(),
        password: form.password,
        studentNo: form.studentNo.trim(),
        relationLabel: form.relationLabel.trim() || undefined,
      });
      if (res.success) {
        await login(form.email.trim(), form.password);
        router.push('/parent/dashboard');
      } else {
        setError(res.error ?? '注册失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '注册失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-[calc(100vh-64px)] items-center justify-center py-8">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <CardTitle className="text-title-24 font-serif text-neutral-10">家长注册</CardTitle>
          <p className="text-neutral-8 text-copy-14 mt-1">绑定孩子学号，随时查看学习进度</p>
        </CardHeader>
        <CardContent>
          <form className="space-y-4" onSubmit={handleSubmit}>
            <div className="space-y-2">
              <Label htmlFor="name">家长姓名</Label>
              <Input
                id="name"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="如：张爸爸"
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="email">邮箱</Label>
              <Input
                id="email"
                type="email"
                value={form.email}
                onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                placeholder="your@example.com"
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="password">密码</Label>
              <Input
                id="password"
                type="password"
                value={form.password}
                onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
                placeholder="至少 6 位"
                required
                minLength={6}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="student-no">孩子学号</Label>
              <Input
                id="student-no"
                value={form.studentNo}
                onChange={(e) => setForm((f) => ({ ...f, studentNo: e.target.value }))}
                placeholder="输入孩子在学校的学生号"
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="relation">关系（可选）</Label>
              <Input
                id="relation"
                value={form.relationLabel}
                onChange={(e) => setForm((f) => ({ ...f, relationLabel: e.target.value }))}
                placeholder="如：爸爸、妈妈"
              />
            </div>
            {error && <p className="text-error text-copy-14">{error}</p>}
            <Button type="submit" className="w-full" disabled={loading}>
              {loading ? '注册中...' : '注册并绑定'}
            </Button>
          </form>
          <p className="text-neutral-8 text-copy-14 text-center mt-4">
            已有账号？{' '}
            <Link href="/login" className="text-accent hover:underline">
              直接登录
            </Link>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
