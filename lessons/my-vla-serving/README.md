---
id: my-vla-serving
title: VLA Serving & GPU Bottlenecks
branch: frontier
requires: [pi0]
hours: 1
summary: VLA 모델의 action expert 디노이징이 왜 GPU 에서 memory-bound 에 고착되는지와, arithmetic intensity · roofline 관점의 VLA 서빙 병목 원리를 공개 논문 근거로 정리한다
papers:
  - title: "π0: A Vision-Language-Action Flow Model for General Robot Control"
    authors: Kevin Black et al.
    year: 2024
    url: https://arxiv.org/abs/2410.24164
  - title: "Beyond LLM Serving: Characterizing Vision-Language-Action Workloads for Embodied AI System Design"
    authors: Seonghun Jung, Sieun Moon, Jiyoung Jeong, Jimin Lee, Jaehyuk Huh
    year: 2026
    url: https://arxiv.org/abs/2610.05062v2
---

# VLA Serving & GPU Bottlenecks

π0 와 GR00T N1 같은 flow matching 기반 VLA 모델은 무거운 VLM 으로 관측을 한 번 읽고, 작은 action expert 로 10 step 안팎의 디노이징을 반복해 행동 chunk 를 만든다. action expert 는 parameter 수가 훨씬 작은데도 실제 GPU 추론에서 지연 비중이 예상보다 크게 나타난다. 연산량이 적은 디노이징 단계가 왜 GPU 연산기를 다 쓰지 못하고 메모리 대역폭에 막히는 것일까?

이 강의는 공개된 VLA 시스템 분석 논문을 바탕으로, 디노이징의 순차 의존성과 작은 토큰 수 때문에 arithmetic intensity 가 낮게 고착되는 구조를 roofline 모델로 정리한다.

## 학습 목표

- VLA 모델의 action expert 디노이징이 왜 GPU 에서 memory-bound 에 고착되는지와, arithmetic intensity · roofline 관점의 VLA 서빙 병목 원리를 공개 논문 근거로 정리한다

## 디노이징의 순차 의존성과 Memory-bound 고착

행동 생성 단계의 디노이징(flow matching · diffusion 반복 정제)이 GPU 에서 memory-bound 에 고착되는 원인은 **스텝 사이의 순차 의존성**과 **스텝당 적은 토큰 수**가 겹치기 때문이다.

GPU 행렬 곱(GEMM)의 효율은 메모리에서 읽고 쓴 바이트당 몇 번의 부동소수점 연산을 수행하는지, 즉 **arithmetic intensity**($\text{FLOPs} \div \text{bytes}$)로 갈린다. 이 값이 하드웨어의 **ridge point**(최대 연산 처리량 $\div$ 메모리 대역폭)보다 낮으면 연산기가 데이터를 기다리며 노는 **memory-bound** 상태가 된다.

같은 가중치 행렬 $W$ 를 한 번 DRAM 에서 읽어 $N$ 개의 입력 토큰에 한꺼번에 곱하면, 가중치 전송량은 그대로인데 계산량은 $N$ 배가 되어 arithmetic intensity 가 크게 올라간다. 예를 들어 $1024 \times 1024$ FP16 가중치(2 MiB)에 입력 행 1 개를 곱하면 연산 집약도는 약 1 FLOP/B 이지만, 128 개 행에 한꺼번에 곱하면 전체 데이터 이동은 2.5 MiB 로 약 1.25 배만 늘고 계산량은 128 배 늘어 102.4 FLOP/B 가 된다.

문제는 action expert 의 디노이징이 $t$ 번째 스텝의 출력이 나와야 $t+1$ 번째 스텝의 입력으로 넣을 수 있는 **순차 의존성**을 가진다는 점이다. 따라서 10 스텝을 배치처럼 한꺼번에 묶어 가중치를 한 번만 읽고 재사용할 수 없다.

결국 매 스텝(매 forward pass)마다 DRAM 에서 같은 가중치를 다시 불러와 고작 10–16 개(또는 단일 요청의 소수 행동 chunk) 토큰에만 곱하는 저효율 GEMM 이 $N$ 번 반복된다. 실제로 Beyond LLM Serving(arXiv:2610.05062v2, §4.2)의 RTX 4090(FP16 ridge point 약 163.9 FLOP/B) 프로파일링에서도 단일 로봇(batch 1) 실행 시 작은 행동 텐서를 반복 처리하는 행동 head GEMM 은 대부분 ridge point 아래(sub-ridge, memory-bound)에 놓인다.

> **오해** memory-bound 는 모델 가중치가 GPU VRAM 용량에 다 들어가지 않아서, 혹은 총 연산량이 너무 많아서 생기는 병목이다.
>
> **사실** memory-bound 는 VRAM 용량 부족이 아니라, 읽은 바이트 대비 연산량(arithmetic intensity)이 하드웨어의 ridge point 보다 낮아 메모리 대역폭이 실행 속도를 제한하는 상태다.

요약하면, 디노이징 스텝 수 $N$ 을 아무리 반복해도 스텝 간 순차 의존성 때문에 가중치를 묶어 재사용하지 못하므로 매 스텝마다 DRAM 가중치 재로딩이 발생해 memory-bound 가 고착된다.

## 정리

**action expert 의 디노이징 10 스텝을 한 배치로 합쳐 가중치를 한 번만 읽지 못하는 이유와, 그 결과 GPU 병목이 어떻게 고착되는가?**

<details><summary>답 보기</summary>

$t$ 번째 스텝의 출력이 나와야 $t+1$ 번째 스텝의 입력으로 넣을 수 있는 순차 의존성 때문에 10 스텝을 한꺼번에 묶어 가중치를 재사용할 수 없다. 결국 매 스텝마다 DRAM 에서 같은 가중치를 다시 불러와 10–16 개 수준의 소수 토큰에만 곱하는 저효율 GEMM 이 $N$ 번 반복되며, arithmetic intensity 가 GPU ridge point 아래에 머물러 memory-bound 가 고착된다.

</details>

## 참고 자료

- [π0: A Vision-Language-Action Flow Model for General Robot Control](https://arxiv.org/abs/2410.24164) (Kevin Black et al., 2024)
- [Beyond LLM Serving: Characterizing Vision-Language-Action Workloads for Embodied AI System Design](https://arxiv.org/abs/2610.05062v2) (Seonghun Jung, Sieun Moon, Jiyoung Jeong, Jimin Lee, Jaehyuk Huh, 2026)
