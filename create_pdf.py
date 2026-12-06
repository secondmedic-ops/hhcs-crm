#!/usr/bin/env python3
"""
Create a PDF document with CareDesk CRM case workflow screenshots.
"""
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.units import mm, cm
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.colors import HexColor
from reportlab.platypus import (
    SimpleDocTemplate, Paragraph, Spacer, Image, PageBreak,
    Table, TableStyle, KeepTogether
)
from reportlab.lib.enums import TA_CENTER, TA_LEFT, TA_JUSTIFY
import os

SCREENSHOTS_DIR = "workflow_screenshots"
OUTPUT_PDF = "CareDesk_CRM_Case_Workflow.pdf"

# Screenshot info: (filename, title, description)
SCREENSHOTS = [
    ("01_login.png", "Login & Role Selection", 
     "CareDesk CRM demo login screen. Select a department (Agent, Coordinator, Supervisor, etc.) to enter the system with pre-seeded demo data."),
    ("02_cases_list.png", "Cases List (All Open Cases)", 
     "Main cases dashboard showing all open cases. Features: quick view filters (My cases, With coordinator, Awaiting review, Ward requests, etc.), search, stage/priority/zone filters, list/board toggle, and CSV export. Click any case row to open details."),
    ("03_case_detail.png", "Case Detail Overview", 
     "Case detail screen showing patient info, services, stage history, SLA status, payments, and timeline. Tabs provide access to Console, Transition, Checklist, and other case-related workflows."),
    ("04_console_tab.png", "Case Console Tab", 
     "Agent console within a case: service start date/time picker, HHNumber field (optional), coordinator contact (tel: link for calls, wa.me for WhatsApp), service items with staff assignment, and case actions (quote, payment, closure)."),
    ("07_agent_console.png", "Agent Console (New Enquiry)", 
     "Standalone agent console for creating new enquiries. Features: service selection with category/type/unit, patient details, preferred service start datetime, coordinator assignment, and real-time SLA tracking."),
    ("08_leads.png", "Provider Leads", 
     "Lead management for service providers (B2B). Shows incoming referrals, vendor price matrix, multi-vendor quote building, and lead routing to providers based on service/category/zone."),
    ("09_ward_requests.png", "Ward Doctor Requests", 
     "Hospital doctor workflow: doctors raise requirements → auto-assigned to their coordinator → coordinator manages as a case. Includes ward location, doctor details, and SLA tracking."),
    ("10_settings.png", "Settings (Rate Card & Admin)", 
     "Administrative settings: rate card management (B2B buying rates, B2C selling rates), vendor price imports, team management, hospital locations, SLA matrix, and integration settings."),
    ("11_mis.png", "MIS Reports", 
     "Management Information System: case volumes, SLA compliance, revenue/margins, staff utilization, vendor performance, and exportable dashboards for leadership review."),
]

def create_pdf():
    doc = SimpleDocTemplate(
        OUTPUT_PDF,
        pagesize=A4,
        rightMargin=20*mm,
        leftMargin=20*mm,
        topMargin=20*mm,
        bottomMargin=20*mm
    )
    
    styles = getSampleStyleSheet()
    
    # Custom styles
    title_style = ParagraphStyle(
        'CustomTitle',
        parent=styles['Title'],
        fontSize=24,
        leading=28,
        textColor=HexColor('#1a1a2e'),
        spaceAfter=6,
        alignment=TA_CENTER,
    )
    
    subtitle_style = ParagraphStyle(
        'CustomSubtitle',
        parent=styles['Normal'],
        fontSize=12,
        leading=16,
        textColor=HexColor('#666666'),
        spaceAfter=20,
        alignment=TA_CENTER,
    )
    
    heading_style = ParagraphStyle(
        'ScreenHeading',
        parent=styles['Heading2'],
        fontSize=14,
        leading=18,
        textColor=HexColor('#1a1a2e'),
        spaceBefore=12,
        spaceAfter=6,
        borderWidth=0,
        borderPadding=0,
    )
    
    desc_style = ParagraphStyle(
        'ScreenDesc',
        parent=styles['Normal'],
        fontSize=10,
        leading=14,
        textColor=HexColor('#333333'),
        spaceAfter=8,
        alignment=TA_JUSTIFY,
    )
    
    footer_style = ParagraphStyle(
        'Footer',
        parent=styles['Normal'],
        fontSize=8,
        leading=10,
        textColor=HexColor('#999999'),
        alignment=TA_CENTER,
    )
    
    story = []
    
    # Cover page
    story.append(Spacer(1, 60*mm))
    story.append(Paragraph("CareDesk CRM", title_style))
    story.append(Spacer(1, 6*mm))
    story.append(Paragraph("Case Workflow Documentation", ParagraphStyle(
        'SubTitle2', parent=title_style, fontSize=18, leading=22, textColor=HexColor('#4a4a6a')
    )))
    story.append(Spacer(1, 10*mm))
    story.append(Paragraph(
        "Hinduja Home Care Services × SecondMedic<br/>"
        "Supabase + Cloudflare Worker + React + MyOperator + Gemini AI",
        subtitle_style
    ))
    story.append(Spacer(1, 30*mm))
    story.append(Paragraph(
        "This document illustrates the end-to-end case management workflow<br/>"
        "from enquiry intake through discharge and closure.",
        ParagraphStyle('CoverDesc', parent=desc_style, fontSize=11, alignment=TA_CENTER)
    ))
    story.append(PageBreak())
    
    # Table of contents
    story.append(Paragraph("Contents", styles['Heading1']))
    story.append(Spacer(1, 4*mm))
    for i, (filename, title, _) in enumerate(SCREENSHOTS, 1):
        story.append(Paragraph(f"{i}. {title}", ParagraphStyle(
            'TOCEntry', parent=styles['Normal'], fontSize=11, leading=16,
            leftIndent=10*mm, spaceAfter=2
        )))
    story.append(PageBreak())
    
    # Screenshots with descriptions
    max_width = 170*mm  # A4 width minus margins
    max_height = 180*mm  # Leave room for text
    
    for i, (filename, title, description) in enumerate(SCREENSHOTS, 1):
        filepath = os.path.join(SCREENSHOTS_DIR, filename)
        
        if not os.path.exists(filepath):
            story.append(Paragraph(f"{i}. {title}", heading_style))
            story.append(Paragraph(f"<i>Screenshot not found: {filename}</i>", desc_style))
            story.append(Spacer(1, 10*mm))
            continue
        
        # Calculate image dimensions to fit page
        from PIL import Image as PILImage
        with PILImage.open(filepath) as img:
            img_width, img_height = img.size
        
        # Scale to fit
        aspect = img_width / img_height
        if aspect > 1:
            # Landscape-ish
            display_width = min(max_width, max_height * aspect)
            display_height = display_width / aspect
        else:
            # Portrait-ish
            display_height = min(max_height, max_width / aspect)
            display_width = display_height * aspect
        
        # Ensure not too tall
        if display_height > max_height:
            display_height = max_height
            display_width = display_height * aspect
        
        story.append(Paragraph(f"{i}. {title}", heading_style))
        story.append(Spacer(1, 2*mm))
        
        # Add screenshot
        story.append(Image(filepath, width=display_width, height=display_height))
        story.append(Spacer(1, 3*mm))
        
        # Add description
        story.append(Paragraph(description, desc_style))
        story.append(Spacer(1, 8*mm))
        
        # Page break after every 2 screenshots to avoid crowding
        if i % 2 == 0 and i < len(SCREENSHOTS):
            story.append(PageBreak())
    
    # Footer page
    story.append(PageBreak())
    story.append(Spacer(1, 60*mm))
    story.append(Paragraph("End of Workflow Documentation", styles['Heading2']))
    story.append(Spacer(1, 10*mm))
    story.append(Paragraph(
        "CareDesk CRM — Hinduja Home Care Services operated by SecondMedic<br/>"
        "Generated from live demo environment with seeded sample data",
        ParagraphStyle('EndNote', parent=desc_style, alignment=TA_CENTER, textColor=HexColor('#666666'))
    ))
    story.append(Spacer(1, 30*mm))
    story.append(Paragraph(
        "Key Workflow Stages:<br/>"
        "1. <b>Enquiry Intake</b> — Phone/WhatsApp/Email/Walk-in → Case created in 'enquiry' stage<br/>"
        "2. <b>Pricing & Quote</b> — Rate card applied → Quote sent (WhatsApp/Email) → Discount approval if >10%<br/>"
        "3. <b>Booking</b> — Slot confirmed → Coordinator assigned → Field staff dispatched<br/>"
        "4. <b>Service Delivery</b> — Staff check-in (geo-tagged) → Service completed → Patient sign-off<br/>"
        "5. <b>Post-Discharge Transition</b> — Hospital validation → Discharge assessment → Partner dispatch → Excel sync<br/>"
        "6. <b>Payment & Closure</b> — Payment collected → Reconciled → Report delivered → Feedback → Case closed<br/>"
        "7. <b>MIS & Audit</b> — SLA compliance, margins, staff utilization, vendor performance",
        ParagraphStyle('WorkflowSummary', parent=desc_style, fontSize=10, leading=14)
    ))
    
    doc.build(story)
    print(f"PDF created: {OUTPUT_PDF}")

if __name__ == "__main__":
    create_pdf()