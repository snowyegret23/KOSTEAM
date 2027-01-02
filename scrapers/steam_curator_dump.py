#!/usr/bin/env python3
import argparse
import csv
import json
import re
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Optional

import requests
from bs4 import BeautifulSoup

SCRIPT_DIR = Path(__file__).parent
DATA_DIR = SCRIPT_DIR.parent / "data"

QUASARPLAY_CURATORS = {
    "quasarplay": {"id": 42788178, "name": "퀘이사플레이", "output": "quasarplay.json"},
    "quasarzone": {"id": 30894603, "name": "퀘이사존", "output": "quasarzone.json"},
}

def remove_review_urls(text: str):
    url_pattern = re.compile(r"(?:https?://|www\.)[^\s\"'<>]+", re.IGNORECASE)
    def replace_url(match):
        token = match.group(0)
        annotation = re.search(r"[,(\[（](?=[가-힣])", token)
        suffix = token[annotation.start():] if annotation else ""
        url = token[:annotation.start()] if annotation else token
        for opening, closing in [("(", ")"), ("[", "]"), ("（", "）")]:
            while url.endswith(closing) and url.count(closing) > url.count(opening):
                suffix = closing + suffix
                url = url[:-1]
        return suffix
    cleaned, count = url_pattern.subn(replace_url, text)
    cleaned = re.sub(r"\(\s*\)|\[\s*\]|（\s*）", "", cleaned)
    return cleaned, count


def sanitize_review_text(text: str):
    if not text:
        return "", False, 0
    cleaned, count = remove_review_urls(text)
    cleaned = re.sub(r"링크\s*:", "", cleaned)
    cleaned = re.sub(r"\n+", "\n", cleaned).strip()
    cleaned = re.sub(r"[,\s]+$", "", cleaned)
    return cleaned, count > 0, count

def to_abs_steam_url(href: str) -> str:
    if not href:
        return ""
    h = href.strip()
    if h.startswith("http://") or h.startswith("https://"):
        return h.split("?")[0]
    if h.startswith("/"):
        return ("https://store.steampowered.com" + h).split("?")[0]
    return h.split("?")[0]

APP_LINK = re.compile(r"^(?:https://store\.steampowered\.com)?/app/([1-9][0-9]*)(?:[/?#]|$)")

class SteamCuratorDumper:
    BASE_URL = "https://store.steampowered.com/curator"

    def __init__(self, curator_id: int, verbose: bool = True, sort: str = "recent", batch_size: int = 100, delay: float = 0.5):
        self.curator_id = curator_id
        self.verbose = verbose
        self.sort = sort
        self.batch_size = int(batch_size)
        self.delay = float(delay)
        if self.batch_size < 1:
            raise ValueError("batch_size must be positive")
        self.session = requests.Session()
        self.session.headers.update({
            "User-Agent": "KOSTEAM/1.0 (+https://github.com/snowyegret23/KOSTEAM)",
            "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
            "Accept": "*/*",
        })
        self.curator_name = None
        self.total_count = 0
        self._curator_page_url = f"{self.BASE_URL}/{self.curator_id}/"
        self._filtered_url = self._curator_page_url + "ajaxgetfilteredrecommendations/"

    def log(self, message: str):
        if self.verbose:
            print(message)

    def get_curator_info(self) -> dict:
        url = self._curator_page_url
        try:
            r = self.session.get(url, timeout=25)
            r.raise_for_status()
            soup = BeautifulSoup(r.text, "html.parser")
            name_elem = soup.find(class_="curator_name") or soup.find("h1")
            if name_elem:
                self.curator_name = name_elem.get_text(strip=True)
            follower_elem = soup.find(class_=re.compile(r"follower|follow_count|num_followers|followers"))
            followers = 0
            if follower_elem:
                m = re.search(r"[\d,]+", follower_elem.get_text())
                if m:
                    digits = re.sub(r"[^0-9]", "", m.group(0))
                    followers = int(digits) if digits else 0
            return {
                "curator_id": self.curator_id,
                "curator_name": self.curator_name,
                "curator_url": url,
                "followers": followers,
            }
        except Exception as e:
            self.log(f"큐레이터 정보 가져오기 실패: {e}")
            return {"curator_id": self.curator_id}

    def _filtered_params(self, start: int, count: int) -> dict:
        return {
            "query": "",
            "start": str(start),
            "count": str(count),
            "dynamic_data": "",
            "tagids": "",
            "sort": self.sort,
            "app_types": "",
            "curations": "",
            "reset": "false",
        }

    def _fetch_filtered(self, start: int, count: int) -> dict:
        headers = {
            "Referer": self._curator_page_url,
            "X-Requested-With": "XMLHttpRequest",
            "Accept": "*/*",
        }
        r = self.session.get(self._filtered_url, params=self._filtered_params(start, count), headers=headers, timeout=25)
        r.raise_for_status()
        return r.json()

    def get_total_count(self) -> int:
        try:
            data = self._fetch_filtered(0, 1)
            if not data.get("success"):
                raise RuntimeError("Curator count request failed")
            total = int(data.get("total_count", 0) or 0)
            self.total_count = total
            return total
        except Exception as e:
            self.log(f"전체 리뷰 수 확인 실패: {e}")
            return 0

    def fetch_reviews(self, progress_callback=None) -> list:
        by_app = {}
        self.total_count = 0
        while True:
            start = len(by_app)
            if start:
                time.sleep(self.delay)
            try:
                data = self._fetch_filtered(start, self.batch_size)
            except (requests.RequestException, ValueError) as e:
                raise RuntimeError(f"Incomplete curator collection at {start}") from e

            if not isinstance(data, dict) or data.get("success") != 1:
                raise RuntimeError(f"Curator request failed at {start}")
            if str(data.get("start")) != str(start) or str(data.get("pagesize")) != str(self.batch_size):
                raise RuntimeError(f"Invalid curator pagination at {start}")
            total = data.get("total_count")
            if not re.fullmatch(r"[1-9][0-9]*", str(total)):
                raise RuntimeError(f"Invalid curator total at {start}")
            if not start:
                self.total_count = int(total)
                self.log(f"총 {self.total_count}개의 리뷰를 가져옵니다...")
            elif int(total) != self.total_count:
                raise RuntimeError(f"Curator total changed at {start}: {self.total_count} -> {total}")

            html = data.get("results_html")
            if not isinstance(html, str) or not html.strip():
                raise RuntimeError(f"Empty curator page at {start}")
            reviews = self._parse_reviews_html(html)
            expected = min(self.batch_size, self.total_count - start)
            if len(reviews) != expected:
                raise RuntimeError(f"Curator page count mismatch at {start}: {len(reviews)}/{expected}")
            for review in reviews:
                appid = review["appid"]
                if appid in by_app:
                    raise RuntimeError(f"Duplicate curator app {appid} at {start}")
                by_app[appid] = review

            progress = len(by_app)
            self.log(f"진행: {progress}/{self.total_count}")
            if progress_callback:
                progress_callback(progress, self.total_count)
            if progress == self.total_count:
                self.log(f"\n완료! {progress}개의 고유 게임 수집됨")
                return list(by_app.values())

    def _parse_reviews_html(self, html: str) -> list:
        soup = BeautifulSoup(html, "html.parser")
        results = []
        for index, card in enumerate(soup.find_all("div", class_="recommendation"), 1):
            link = card.find("a", href=APP_LINK)
            if not link:
                raise RuntimeError(f"Missing Steam app link on curator card {index}")
            href = link["href"]
            appid = APP_LINK.match(href).group(1)
            if link.get("data-ds-appid", appid) != appid:
                raise RuntimeError(f"Mismatched Steam app ID on curator card {index}")

            description = card.find(class_="recommendation_desc")
            raw_review = description.get_text("\n", strip=True) if description else ""
            if not raw_review:
                raise RuntimeError(f"Missing curator review for app {appid}")
            clean_review, has_url, url_count = sanitize_review_text(raw_review)

            classes = card.get("class", [])
            if "not_recommended" in classes or "negative" in classes or card.find(class_="color_not_recommended"):
                rec_type = "not_recommended"
            elif "informational" in classes or card.find(class_="color_informational"):
                rec_type = "informational"
            else:
                rec_type = "recommended"

            results.append({
                "appid": appid,
                "url": to_abs_steam_url(href),
                "curator_url": f"https://store.steampowered.com/app/{appid}/?curator_clanid={self.curator_id}",
                "review": clean_review,
                "review_has_url": has_url,
                "review_url_count": url_count,
                "type": rec_type,
            })
        return results

    def export_json(self, reviews: list, output_file: str):
        data = {
            "curator_id": self.curator_id,
            "curator_name": self.curator_name or f"Curator #{self.curator_id}",
            "curator_url": self._curator_page_url,
            "total_games": len(reviews),
            "exported_at": datetime.now().isoformat(),
            "games": reviews,
        }
        Path(output_file).parent.mkdir(parents=True, exist_ok=True)
        with open(output_file, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        self.log(f"JSON 파일 저장됨: {output_file}")

    def export_csv(self, reviews: list, output_file: str):
        Path(output_file).parent.mkdir(parents=True, exist_ok=True)
        with open(output_file, "w", encoding="utf-8-sig", newline="") as f:
            writer = csv.DictWriter(
                f,
                fieldnames=["appid", "url", "curator_url", "review", "review_has_url", "review_url_count", "type"],
            )
            writer.writeheader()
            writer.writerows(reviews)
        self.log(f"CSV 파일 저장됨: {output_file}")

    def export_txt(self, reviews: list, output_file: str):
        Path(output_file).parent.mkdir(parents=True, exist_ok=True)
        with open(output_file, "w", encoding="utf-8") as f:
            for review in reviews:
                f.write(f"{review.get('url', '')}\n")
        self.log(f"TXT 파일 저장됨: {output_file}")

    def export_appids(self, reviews: list, output_file: str):
        Path(output_file).parent.mkdir(parents=True, exist_ok=True)
        with open(output_file, "w", encoding="utf-8") as f:
            for review in reviews:
                f.write(f"{review.get('appid', '')}\n")
        self.log(f"AppID 파일 저장됨: {output_file}")

def extract_curator_id(input_str: str) -> Optional[int]:
    m = re.search(r"curator/(\d+)", input_str)
    if m:
        return int(m.group(1))
    if input_str.isdigit():
        return int(input_str)
    return None

def run_quasarplay_dump(sort: str):
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    print("=" * 60)
    print("퀘이사플레이 큐레이터 덤프")
    print("=" * 60)
    completed = []
    for _, config in QUASARPLAY_CURATORS.items():
        print(f"\n[{config['name']}] 덤프 시작...")
        print(f"  큐레이터 ID: {config['id']}")
        dumper = SteamCuratorDumper(config["id"], verbose=True, sort=sort)
        info = dumper.get_curator_info()
        if info.get("followers") is not None:
            print(f"  팔로워: {info.get('followers', 0):,}명")
        reviews = dumper.fetch_reviews()
        completed.append((dumper, reviews, DATA_DIR / config["output"]))
    for dumper, reviews, output_path in completed:
        dumper.export_json(reviews, str(output_path))
        print(f"  저장됨: {output_path} ({len(reviews)}개 게임)")
    print("\n" + "=" * 60)
    print("퀘이사플레이 큐레이터 덤프 완료!")
    print("=" * 60)

def main():
    parser = argparse.ArgumentParser(description="Steam 큐레이터 리뷰 덤프 도구")
    parser.add_argument("curator", nargs="?", help="큐레이터 ID 또는 URL")
    parser.add_argument("-o", "--output", help="출력 파일명")
    parser.add_argument("-f", "--format", choices=["json", "csv", "txt", "appids"], default="json", help="출력 형식")
    parser.add_argument("-q", "--quiet", action="store_true", help="진행 상황 출력 안함")
    parser.add_argument("--sort", default="recent", help="정렬 (recent 등)")
    parser.add_argument("--quasarplay", action="store_true", help="퀘이사플레이/퀘이사존 둘 다 덤프")
    args = parser.parse_args()

    if args.quasarplay:
        run_quasarplay_dump(sort=args.sort)
        return

    if not args.curator:
        parser.error("curator 인자가 필요합니다. 또는 --quasarplay 옵션을 사용하세요.")

    curator_id = extract_curator_id(args.curator)
    if not curator_id:
        print(f"오류: 유효하지 않은 큐레이터 ID 또는 URL: {args.curator}")
        sys.exit(1)

    if args.output:
        output_file = args.output
    else:
        ext = "txt" if args.format in ["txt", "appids"] else args.format
        output_file = f"curator_{curator_id}_reviews.{ext}"

    print("=" * 60)
    print("Steam 큐레이터 리뷰 덤프 도구")
    print("=" * 60)
    print(f"큐레이터 ID: {curator_id}")
    print(f"출력 형식: {args.format}")
    print(f"출력 파일: {output_file}")
    print()

    dumper = SteamCuratorDumper(curator_id, verbose=not args.quiet, sort=args.sort)
    info = dumper.get_curator_info()
    if info.get("curator_name"):
        print(f"큐레이터: {info['curator_name']}")
    if info.get("followers") is not None:
        print(f"팔로워: {info.get('followers', 0):,}명")
    print()

    reviews = dumper.fetch_reviews()
    if not reviews:
        print("리뷰를 가져오지 못했습니다.")
        sys.exit(1)

    if args.format == "json":
        dumper.export_json(reviews, output_file)
    elif args.format == "csv":
        dumper.export_csv(reviews, output_file)
    elif args.format == "txt":
        dumper.export_txt(reviews, output_file)
    elif args.format == "appids":
        dumper.export_appids(reviews, output_file)

    print()
    print("=" * 60)
    print(f"완료! 총 {len(reviews)}개의 게임 정보가 저장되었습니다.")
    print("=" * 60)

if __name__ == "__main__":
    main()
